import { assertFixedLoanBankAllocation, postFixedLoanJournal } from "./d2/integration/fixedLoanOriginalBridge/posting.js";
import { fixedLoanFundingBalances, observeFixedLoanBankSequence, prepareFixedLoanBankSequence } from "./d2/integration/fixedLoanOriginalBridge/bank.js";
import { qualifyCalculatedFixedLoanService, qualifyFixedLoanExtra, type FixedLoanOriginalReference } from "./d2/integration/fixedLoanOriginalBridge/source.js";
import { observeStandaloneFixedLoanRun } from "./d2/integration/fixedLoanOriginalBridge/observation.js";
import { evidenceBuffer, type SummaryOperationSink } from "./r3/summarySink.js";
import { accountingTransactionId, createAccountingLeg, createAccountingTransaction, type AccountId, type AccountingLegDraft, type AccountingTransaction, type LiabilityId } from "../accounting/index.js";
import { ValidationError, failValidation, issueCodes, validationIssue, type ValidationIssue } from "../diagnostics/index.js";
import { createFundingPolicy, fundingConstraintId, isAcceptedFundingResolution, resolveAllOrNothingFunding, resolveFunding, type AllOrNothingConstraintOutcome, type AllOrNothingLiquidityShortfall, type ConstraintOutcome, type FundingPolicy, type LiquidityShortfall } from "../funding/index.js";
import { domainId, generatedOccurrenceKey, type DomainId, type GeneratedOccurrenceKey } from "../identity/index.js";
import { calculationTraceId, calculationTraceRef, freezeTraceRefs, mergeTraceRefs, type CalculationTraceRef } from "../lineage/index.js";
import { createFactProvenance, type FactProvenance, type ModelGeneratedFactProvenance } from "../model/provenance.js";
import { fixedMortgagePayment, mortgageInterest } from "../rules/index.js";
import { createSemanticEffect, type SemanticEffect } from "../semantics/effect.js";
import { applySettlement, claimId, createObligation, createRight, createSettlement, createSettlementProposal, recognitionId, semanticEffectId, settlementId, settlementProposalId, type Obligation, type RecognitionFact, type Right, type Settlement, type SettlementProposal } from "../semantics/index.js";
import { assertAuthoritativeStateCurrency, cloneAuthoritativeState, observeAuthoritativeSourceHistory, registerAuthoritativeIdentity, createIndexedRecognitionFact as createRecognitionFact, authoritativeClaimHistory, activeAuthoritativeClaims, type AuthoritativeState } from "../state/index.js";
import { deriveStatements, type Statements } from "../statements/index.js";
import { utcMonthDifference, utcMonthlyOccurrences, utcMonthlyPeriods, type Instant, type Period } from "../time/index.js";
import { Money, RateBasis, RoundingPolicy, sumMoney, type Currency, type Rate } from "../values/index.js";
import { createPrimitiveRuntimeStateStore, executePeriodWorkCandidate, type PeriodWork, type PrimitiveRuntimeStateStore } from "./period.js";
import { createInputFingerprint, createRunMetadata, type RunContext, type RunMetadata } from "./run.js";
import { assertConsumerDebtContention, buildHouseholdScheduledPlan, type HouseholdWorkDescriptor } from "./intraperiodScheduler.js";
import { indexReachability } from "./r3/ordering.js";

export type HouseholdId = DomainId<"household">;
export type PersonId = DomainId<"person">;
export type LoanContractId = DomainId<"loan-contract">;
export type ExtraPrincipalPaymentId = DomainId<"extra-principal-payment">;
export type PrimitiveInstanceId = DomainId<"primitive-instance">;

export interface ExtraPrincipalPayment { readonly id: ExtraPrincipalPaymentId; readonly scheduledAt: Instant; readonly amount: Money; readonly fundingPolicy: FundingPolicy; readonly primitiveInstanceId: PrimitiveInstanceId; readonly sourceTraceRefs?: readonly CalculationTraceRef[]; }
export type DebtFamily = "mortgage" | "auto" | "student";

export interface FixedAmortizingLoan {
  readonly originalSource?: FixedLoanOriginalReference;
  readonly debtFamily?: DebtFamily;
  readonly id: LoanContractId; readonly ownerId: PersonId | HouseholdId; readonly principalLiabilityId: LiabilityId; readonly interestPayableLiabilityId: LiabilityId; readonly originalPrincipal: Money; readonly annualRate: Rate; readonly totalPayments: number;
  readonly rateType: "fixed"; readonly paymentFrequency: "monthly"; readonly interestConvention: "nominal_annual_12"; readonly amortization: "fully_amortizing"; readonly paymentResetPolicy: "fixed_no_recast"; readonly interestCapitalization: "none"; readonly partialPaymentPolicy: "all_or_nothing";
  readonly paymentSchedule: { readonly kind: "utc_monthly"; readonly anchor: Instant; readonly invalidDayPolicy: "skip" }; readonly fundingPolicy: FundingPolicy; readonly settlementPriority: number; readonly extraPrincipalPayments?: readonly ExtraPrincipalPayment[]; readonly postingRounding: RoundingPolicy;
  readonly primitiveIds: { readonly schedule: PrimitiveInstanceId; readonly amortization: PrimitiveInstanceId; readonly accrual: PrimitiveInstanceId };
  readonly sourceTraceRefs?: readonly CalculationTraceRef[];
}
export interface VerticalSlice4Input { readonly householdId: HouseholdId; readonly ownerId: PersonId; readonly baseCurrency: Currency; readonly loans: readonly FixedAmortizingLoan[]; }
export type VerticalSlice4ConstraintOutcome = ConstraintOutcome | AllOrNothingConstraintOutcome;
export type LiabilityShortfallOrigin = "required_debt_service" | "extra_principal";
export type VerticalSlice4LiquidityShortfall = (LiquidityShortfall | AllOrNothingLiquidityShortfall) & { readonly origin: LiabilityShortfallOrigin };
export interface LiabilityPeriodResult { readonly loanId: LoanContractId; readonly occurrenceId: GeneratedOccurrenceKey; readonly scheduledAt: Instant; readonly openingPrincipal: Money; readonly contractualPayment: Money; readonly currentInterest: Money; readonly scheduledPayment: Money; readonly scheduledPrincipalPaid: Money; readonly extraPrincipalPaid: Money; readonly endingPrincipal: Money; readonly outstandingInterest: Money; readonly scheduledFundingStatus: ConstraintOutcome["status"]; readonly extraFundingStatus?: ConstraintOutcome["status"]; readonly traceRefs: readonly CalculationTraceRef[]; }
export interface VerticalSlice4PeriodResult { readonly period: Period; readonly liabilities: readonly LiabilityPeriodResult[]; readonly interestExpense: Money; readonly principalReduction: Money; readonly endingPrincipal: Money; readonly outstandingInterest: Money; readonly transactions: readonly AccountingTransaction[]; readonly recognitions: readonly RecognitionFact[]; readonly settlementProposals: readonly SettlementProposal[]; readonly settlements: readonly Settlement[]; readonly effects: readonly SemanticEffect[]; readonly constraintOutcomes: readonly VerticalSlice4ConstraintOutcome[]; readonly liquidityShortfalls: readonly VerticalSlice4LiquidityShortfall[]; readonly statements: Statements; readonly diagnostics: readonly ValidationIssue[]; readonly traceRefs: readonly CalculationTraceRef[]; }
export interface VerticalSlice4RunInput { readonly runContext: RunContext; readonly openingState: AuthoritativeState; readonly input: VerticalSlice4Input; readonly months?: number; readonly primitiveState?: PrimitiveRuntimeStateStore; }
export interface VerticalSlice4RunResult { readonly status: "completed" | "incomplete"; readonly runMetadata: RunMetadata; readonly requestedHorizon: Period; readonly reachedThrough?: Instant; readonly stoppedAt?: Instant; readonly state: AuthoritativeState; readonly primitiveState: PrimitiveRuntimeStateStore; readonly periods: readonly VerticalSlice4PeriodResult[]; readonly diagnostics: readonly ValidationIssue[]; }

interface MutableLiabilityResult { loanId: LoanContractId; occurrenceId: GeneratedOccurrenceKey; scheduledAt: Instant; openingPrincipal: Money; contractualPayment: Money; currentInterest: Money; scheduledPayment: Money; scheduledPrincipalPaid: Money; extraPrincipalPaid: Money; endingPrincipal: Money; outstandingInterest: Money; scheduledFundingStatus: ConstraintOutcome["status"]; extraFundingStatus?: ConstraintOutcome["status"]; traceRefs: readonly CalculationTraceRef[]; }
interface PendingExtra { readonly original: ReturnType<typeof qualifyCalculatedFixedLoanService> | undefined; readonly loan: FixedAmortizingLoan; readonly instruction: ExtraPrincipalPayment; readonly proposedAmount: Money; readonly traceRefs: readonly CalculationTraceRef[]; readonly result: MutableLiabilityResult; }

export type PreparedVerticalSlice4Operation =
  | { readonly kind: "required_service"; readonly descriptor: HouseholdWorkDescriptor; readonly loan: FixedAmortizingLoan; readonly scheduledAt: Instant }
  | { readonly kind: "extra_principal"; readonly descriptor: HouseholdWorkDescriptor; readonly loan: FixedAmortizingLoan; readonly instruction: ExtraPrincipalPayment; readonly scheduledAt: Instant };

export interface PreparedVerticalSlice4Period {
  readonly period: Period;
  /** The candidate state/runtime inspected while deciding which debt work exists. */
  readonly state: AuthoritativeState;
  readonly primitiveState: PrimitiveRuntimeStateStore;
  readonly descriptors: readonly HouseholdWorkDescriptor[];
  readonly operations: readonly PreparedVerticalSlice4Operation[];
  readonly traceRefs: readonly CalculationTraceRef[];
}

export interface ExecutedVerticalSlice4Operation {
  readonly state: AuthoritativeState;
  readonly primitiveState: PrimitiveRuntimeStateStore;
  readonly period?: VerticalSlice4PeriodResult;
  readonly transactions: readonly AccountingTransaction[];
  readonly recognitions: readonly RecognitionFact[];
  readonly settlementProposals: readonly SettlementProposal[];
  readonly settlements: readonly Settlement[];
  readonly effects: readonly SemanticEffect[];
  readonly constraintOutcomes: readonly VerticalSlice4ConstraintOutcome[];
  readonly liquidityShortfalls: readonly VerticalSlice4LiquidityShortfall[];
  readonly diagnostics: readonly ValidationIssue[];
  readonly traceRefs: readonly CalculationTraceRef[];
}

const invalid = (message: string, fieldPath: string, unsupported = false): never => failValidation({ severity: "error", code: unsupported ? issueCodes.liabilityConfigurationUnsupported : issueCodes.verticalSlice4InputInvalid, message, entityType: "vertical_slice_4", fieldPath });
// Classification changes labels only; P22/P24, source/occurrence identities,
// funding order and accounting legs remain shared.
type DebtClassification = Readonly<{
  identityPrefix: string; interestExpense: string; interestPayable: string;
  principalDue: string; extraOption: string; interestRecognition: string;
  interestSettlement: string; principalPayment: string; extraPayment: string;
}>;
const debtClassifications = {
  mortgage: Object.freeze({
    identityPrefix: "mortgage",
    interestExpense: "mortgage_interest_expense",
    interestPayable: "mortgage_interest_payable",
    principalDue: "mortgage_principal_due",
    extraOption: "mortgage_extra_principal_option",
    interestRecognition: "mortgage_interest_recognition",
    interestSettlement: "mortgage_interest_settlement",
    principalPayment: "mortgage_principal_payment",
    extraPayment: "mortgage_extra_principal",
  }),
  auto: Object.freeze({
    identityPrefix: "auto_loan",
    interestExpense: "auto_loan_interest_expense",
    interestPayable: "auto_loan_interest_payable",
    principalDue: "auto_loan_principal_due",
    extraOption: "auto_loan_extra_principal_option",
    interestRecognition: "auto_loan_interest_recognition",
    interestSettlement: "auto_loan_interest_settlement",
    principalPayment: "auto_loan_principal_payment",
    extraPayment: "auto_loan_extra_principal",
  }),
  student: Object.freeze({
    identityPrefix: "student_loan",
    interestExpense: "student_loan_interest_expense",
    interestPayable: "student_loan_interest_payable",
    principalDue: "student_loan_principal_due",
    extraOption: "student_loan_extra_principal_option",
    interestRecognition: "student_loan_interest_recognition",
    interestSettlement: "student_loan_interest_settlement",
    principalPayment: "student_loan_principal_payment",
    extraPayment: "student_loan_extra_principal",
  }),
} satisfies Readonly<Record<DebtFamily, DebtClassification>>;
const classification = (loan: FixedAmortizingLoan): DebtClassification => {
  const family = loan.debtFamily === undefined ? "mortgage" : loan.debtFamily;
  if (!Object.hasOwn(debtClassifications, family)) invalid("Unsupported debt family", `loans.${loan.id}.debtFamily`, true);
  return debtClassifications[family];
};
const canonicalLoan = (loan: FixedAmortizingLoan): FixedAmortizingLoan => {
  if (loan.debtFamily !== "mortgage") return loan;
  const { debtFamily: _family, ...legacy } = loan;
  return legacy;
};

const periodFailure = (message: string, entityId?: string): never => failValidation({ severity: "error", code: issueCodes.verticalSlice4InputInvalid, message, entityType: "vertical_slice_4_period", ...(entityId === undefined ? {} : { entityId }) });
const transaction = (id: string, date: Instant, type: string, legs: readonly AccountingLegDraft[], traceRefs: readonly CalculationTraceRef[]): AccountingTransaction => createAccountingTransaction({ id: accountingTransactionId(id), date, type, legs: legs.map((leg) => createAccountingLeg({ ...leg, traceRefs: leg.traceRefs ?? traceRefs })), traceRefs });
const refs = (loan: FixedAmortizingLoan, at: Instant): readonly CalculationTraceRef[] => mergeTraceRefs(
  [calculationTraceRef(calculationTraceId(`vs4:loan:${loan.id}:opening-principal:${at}`)), calculationTraceRef(calculationTraceId(`vs4:loan:${loan.id}:interest-accrual:${at}`)), calculationTraceRef(calculationTraceId(`vs4:loan:${loan.id}:amortization:${at}`)), calculationTraceRef(calculationTraceId(`vs4:loan:${loan.id}:funding:${at}`))],
  loan.sourceTraceRefs,
  (loan.extraPrincipalPayments ?? []).find((extra) => extra.scheduledAt === at)?.sourceTraceRefs,
)!;
const provenance = (loan: FixedAmortizingLoan, at: Instant, occurrenceId: GeneratedOccurrenceKey): ModelGeneratedFactProvenance => createFactProvenance({ factKind: "model_generated", sourceType: "model", sourceId: loan.primitiveIds.schedule, effectiveAt: at, generatedOccurrenceKey: occurrenceId }) as ModelGeneratedFactProvenance;
const balances = (state: AuthoritativeState): Readonly<Record<string, Money>> => Object.fromEntries(Object.entries(state.accounts).map(([id, account]) => [id, account.cash]));
const validatePolicy = (policy: FundingPolicy, openingState: AuthoritativeState, currency: Currency, path: string): void => { createFundingPolicy(policy); if (policy.allowPartial || policy.insufficientFundsBehavior !== "unfunded") invalid("PR 10 supports only all-or-nothing unfunded mortgage funding", path, true); for (const source of policy.orderedSources) { const account = openingState.accounts[source.accountId] ?? invalid(`Funding source ${source.accountId} does not exist`, path); if (!account.cash.currency.equals(currency)) invalid(`Funding source ${source.accountId} currency does not match the run`, path); } };
const canonicalInput = (input: VerticalSlice4Input): unknown => Object.freeze({ ...input, loans: Object.freeze([...input.loans].sort((a, b) => a.id.localeCompare(b.id)).map((loan) => Object.freeze({ ...canonicalLoan(loan), extraPrincipalPayments: Object.freeze([...(loan.extraPrincipalPayments ?? [])].sort((a, b) => a.id.localeCompare(b.id))) }))) });
const claimsFor = (state: AuthoritativeState, liabilityId: LiabilityId, category: string): readonly Obligation[] => activeAuthoritativeClaims(state, category, liabilityId).filter((claim): claim is Obligation => claim.kind === "obligation").sort((left, right) => left.recognizedAt.localeCompare(right.recognizedAt) || left.id.localeCompare(right.id));
const claimTotal = (claims: readonly Obligation[], currency: Currency): Money => sumMoney(claims.map((claim) => claim.outstandingAmount), currency);
const policiesShareSource = (left: FundingPolicy, right: FundingPolicy): boolean => left.orderedSources.some((source) => right.orderedSources.some((other) => other.accountId === source.accountId));
const firstContractMonth = (loan: FixedAmortizingLoan): Instant => `${loan.paymentSchedule.anchor.slice(0, 8)}01T00:00:00.000Z` as Instant;
const contractualSchedules = new WeakMap<FixedAmortizingLoan, readonly Instant[]>();
const indexedContractSchedule = (loan: FixedAmortizingLoan): readonly Instant[] | undefined => {
  if (!Object.isFrozen(loan) || !Object.isFrozen(loan.paymentSchedule)) return undefined;
  const existing = contractualSchedules.get(loan);
  if (existing !== undefined) return existing;
  const schedule: Instant[] = [];
  let month = firstContractMonth(loan);
  while (schedule.length < loan.totalPayments) {
    const period = utcMonthlyPeriods(month, 1)[0]!;
    const occurrence = utcMonthlyOccurrences(loan.paymentSchedule.anchor, period, loan.paymentSchedule.invalidDayPolicy)[0];
    if (occurrence !== undefined) schedule.push(occurrence);
    month = period.end;
  }
  const result = Object.freeze(schedule);
  contractualSchedules.set(loan, result);
  return result;
};
const contractLowerBound = (schedule: readonly Instant[], at: Instant): number => {
  let low = 0; let high = schedule.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (schedule[middle]! < at) low = middle + 1; else high = middle;
  }
  return low;
};
/** Finite contract membership, independent of the caller's simulation window. */
const isContractualOccurrence = (loan: FixedAmortizingLoan, scheduledAt: Instant): boolean => {
  const indexed = indexedContractSchedule(loan);
  if (indexed !== undefined) return indexed[contractLowerBound(indexed, scheduledAt)] === scheduledAt;
  let month = firstContractMonth(loan); let found = 0;
  while (found < loan.totalPayments) {
    const period = utcMonthlyPeriods(month, 1)[0]!;
    if (period.start > scheduledAt) return false;
    const occurrence = utcMonthlyOccurrences(loan.paymentSchedule.anchor, period, loan.paymentSchedule.invalidDayPolicy)[0];
    if (occurrence !== undefined) { if (occurrence === scheduledAt) return true; if (occurrence > scheduledAt) return false; found += 1; }
    month = period.end;
  }
  return false;
};
const contractualOccurrencesBefore = (loan: FixedAmortizingLoan, before: Instant): number => {
  const indexed = indexedContractSchedule(loan);
  if (indexed !== undefined) return contractLowerBound(indexed, before);
  let month = firstContractMonth(loan); let count = 0;
  while (count < loan.totalPayments) {
    const period = utcMonthlyPeriods(month, 1)[0]!;
    if (period.start >= before) break;
    const occurrence = utcMonthlyOccurrences(loan.paymentSchedule.anchor, period, loan.paymentSchedule.invalidDayPolicy)[0];
    if (occurrence !== undefined) { if (occurrence >= before) break; count += 1; }
    month = period.end;
  }
  return count;
};
const committedContractualPrefixInRun = (request: VerticalSlice4RunInput, loan: FixedAmortizingLoan, scheduledBeforeRun: number): number => {
  const remainingContractual = Math.max(0, loan.totalPayments - scheduledBeforeRun);
  if (remainingContractual === 0) return 0;
  const months = utcMonthDifference(request.runContext.simulationStart, request.runContext.simulationEnd);
  const periods = utcMonthlyPeriods(request.runContext.simulationStart, months);
  const committedKeys = request.openingState.identities.generatedOccurrenceKeys;
  let prefix = 0;
  for (const period of periods) {
    const occurrence = utcMonthlyOccurrences(loan.paymentSchedule.anchor, period, loan.paymentSchedule.invalidDayPolicy)[0];
    if (occurrence === undefined) continue;
    if (prefix >= remainingContractual) break;
    const key = generatedOccurrenceKey({ scenarioId: request.runContext.scenarioId, primitiveInstanceId: loan.primitiveIds.schedule, scheduledAt: occurrence, semanticEffectType: "liability-payment", economicTargetId: loan.principalLiabilityId });
    if (!committedKeys.includes(key)) break;
    prefix += 1;
  }
  return prefix;
};

const validatePrimitiveResume = (request: VerticalSlice4RunInput, loan: FixedAmortizingLoan): void => {
  const principal = request.openingState.liabilities[loan.principalLiabilityId]!.balance;
  const principalDue = claimTotal(claimsFor(request.openingState, loan.principalLiabilityId, classification(loan).principalDue), request.input.baseCurrency);
  const interestDue = claimTotal(claimsFor(request.openingState, loan.interestPayableLiabilityId, classification(loan).interestPayable), request.input.baseCurrency);
  const interestPayable = request.openingState.liabilities[loan.interestPayableLiabilityId]!.balance;
  if (principalDue.compare(principal) > 0) invalid("Outstanding required-principal claims cannot exceed authoritative principal", `primitiveState.${loan.primitiveIds.amortization}`);
  if (!interestDue.equals(interestPayable)) invalid("Outstanding interest claims must reconcile to the authoritative interest-payable liability", `primitiveState.${loan.primitiveIds.accrual}`);
  // A reconciled paid-off loan has no remaining semantic work.  It must not
  // require invented P22/P24 history merely because its original contract
  // predates the forecast window.
  if (!principal.isPositive() && !interestPayable.isPositive() && !principalDue.isPositive() && !interestDue.isPositive()) return;
  const rawAmortizationState = request.primitiveState?.[loan.primitiveIds.amortization];
  const rawAccrualState = request.primitiveState?.[loan.primitiveIds.accrual];
  const amortizationState = rawAmortizationState === undefined ? undefined : rawAmortizationState.primitiveId === "P22" ? rawAmortizationState : invalid("Amortization primitive state has the wrong primitive kind", `primitiveState.${loan.primitiveIds.amortization}`);
  const accrualState = rawAccrualState === undefined ? undefined : rawAccrualState.primitiveId === "P24" ? rawAccrualState : invalid("Accrual primitive state has the wrong primitive kind", `primitiveState.${loan.primitiveIds.accrual}`);
  const historicalClaims = principalDue.isPositive() || interestDue.isPositive(); const scheduledBeforeRun = contractualOccurrencesBefore(loan, request.runContext.simulationStart);
  if ((principal.compare(loan.originalPrincipal) < 0 || historicalClaims || scheduledBeforeRun > 0) && amortizationState === undefined) invalid("A resumed loan with prior contractual activity requires compatible P22 runtime state", `primitiveState.${loan.primitiveIds.amortization}`);
  if (amortizationState === undefined) { if (accrualState !== undefined) invalid("P24 resume state requires matching P22 progress", `primitiveState.${loan.primitiveIds.accrual}`); return; }
  const state = amortizationState.state;
  if (state.evaluations > loan.totalPayments) invalid("P22 evaluation progress cannot exceed contractual payment count", `primitiveState.${loan.primitiveIds.amortization}.evaluations`);
  if (state.evaluations === loan.totalPayments && principal.isPositive() && !principalDue.equals(principal)) invalid("Matured principal must be fully represented by outstanding required-principal claims", `primitiveState.${loan.primitiveIds.amortization}`);
  const debtStillActive = principal.isPositive() || historicalClaims;
  const expectedProgress = scheduledBeforeRun + committedContractualPrefixInRun(request, loan, scheduledBeforeRun);
  if ((debtStillActive && state.evaluations !== expectedProgress) || (!debtStillActive && state.evaluations > expectedProgress)) invalid("P22 resume progress must reconcile exactly with committed contractual occurrences while debt remains active", `primitiveState.${loan.primitiveIds.amortization}.evaluations`);
  if (state.evaluations > 0) {
    const expectedPayment = fixedMortgagePayment(loan.originalPrincipal, loan.annualRate, loan.totalPayments, loan.postingRounding);
    if (state.contractualPayment === undefined || state.originalPrincipal === undefined || state.totalPayments !== loan.totalPayments || !state.contractualPayment.equals(expectedPayment) || !state.originalPrincipal.equals(loan.originalPrincipal)) invalid("P22 resume state does not match the loan contract", `primitiveState.${loan.primitiveIds.amortization}`);
    const compatibleAccrualState = accrualState ?? invalid("P22 resume state requires matching P24 progress", `primitiveState.${loan.primitiveIds.accrual}`);
    if (compatibleAccrualState.state.evaluations < state.evaluations || (state.evaluations < loan.totalPayments && compatibleAccrualState.state.evaluations !== state.evaluations)) invalid("P22/P24 resume progress is economically inconsistent", `primitiveState.${loan.primitiveIds.accrual}.evaluations`);
    if (compatibleAccrualState.state.lastAccruedAmount !== undefined && !compatibleAccrualState.state.lastAccruedAmount.currency.equals(request.input.baseCurrency)) invalid("P24 resume state currency does not match the loan", `primitiveState.${loan.primitiveIds.accrual}.lastAccruedAmount`);
  }
};

const validate = (request: VerticalSlice4RunInput, periods: readonly Period[]): void => {
  const { input, openingState, runContext } = request;
  if (!input.baseCurrency.equals(runContext.baseCurrency)) invalid("Slice currency must match the run context", "input.baseCurrency"); assertAuthoritativeStateCurrency(openingState, input.baseCurrency);
  if (input.loans.length === 0) invalid("At least one loan is required", "input.loans");
  if (periods.length === 0 || periods[0]!.start !== runContext.simulationStart || periods[periods.length - 1]!.end !== runContext.simulationEnd) invalid("Monthly periods must exactly cover the run horizon", "months");
  const stableIds: string[] = [];
  for (const loan of input.loans) {
    classification(loan);
    stableIds.push(loan.id, loan.primitiveIds.schedule, loan.primitiveIds.amortization, loan.primitiveIds.accrual, ...(loan.extraPrincipalPayments ?? []).flatMap((extra) => [extra.id, extra.primitiveInstanceId]));
    const principal = openingState.liabilities[loan.principalLiabilityId] ?? invalid(`Principal liability ${loan.principalLiabilityId} is missing`, `loans.${loan.id}.principalLiabilityId`); const payable = openingState.liabilities[loan.interestPayableLiabilityId] ?? invalid(`Interest-payable liability ${loan.interestPayableLiabilityId} is missing`, `loans.${loan.id}.interestPayableLiabilityId`);
    if (loan.principalLiabilityId === loan.interestPayableLiabilityId) invalid("Principal and interest payable require distinct liability state targets", `loans.${loan.id}.interestPayableLiabilityId`);
    if (!principal.balance.currency.equals(input.baseCurrency) || !payable.balance.currency.equals(input.baseCurrency) || !loan.originalPrincipal.currency.equals(input.baseCurrency)) invalid("Loan Money values must use the run base currency", `loans.${loan.id}`);
    if (loan.originalPrincipal.isNegative() || principal.balance.isNegative() || payable.balance.isNegative()) invalid("Loan opening balances cannot be negative", `loans.${loan.id}`);
    if (principal.balance.compare(loan.originalPrincipal) > 0) invalid("Current principal cannot exceed original principal when new draws are unsupported", `loans.${loan.id}.principalLiabilityId`, true);
    if (loan.rateType !== "fixed" || loan.paymentFrequency !== "monthly" || loan.interestConvention !== "nominal_annual_12" || loan.amortization !== "fully_amortizing" || loan.paymentResetPolicy !== "fixed_no_recast" || loan.interestCapitalization !== "none" || loan.partialPaymentPolicy !== "all_or_nothing") invalid("Unsupported loan product configuration", `loans.${loan.id}`, true);
    if (loan.annualRate.convention.basis !== RateBasis.NominalAnnual || loan.annualRate.convention.compoundingPeriodsPerYear !== 12 || loan.annualRate.value.isNegative()) invalid("Loan rate must be a non-negative explicit nominal annual Rate with 12 compounding periods", `loans.${loan.id}.annualRate`, true);
    if (!Number.isSafeInteger(loan.totalPayments) || loan.totalPayments <= 0) invalid("Loan totalPayments must be a positive safe integer", `loans.${loan.id}.totalPayments`); if (!Number.isSafeInteger(loan.settlementPriority) || loan.settlementPriority < 0) invalid("Loan settlementPriority must be a non-negative safe integer", `loans.${loan.id}.settlementPriority`); if (loan.paymentSchedule.kind !== "utc_monthly" || loan.paymentSchedule.invalidDayPolicy !== "skip") invalid("Only deterministic UTC monthly payment schedules are supported", `loans.${loan.id}.paymentSchedule`, true); if (loan.postingRounding.scale !== input.baseCurrency.minorUnitScale) invalid("Loan posting rounding must use currency settlement precision", `loans.${loan.id}.postingRounding`);
    validatePolicy(loan.fundingPolicy, openingState, input.baseCurrency, `loans.${loan.id}.fundingPolicy`);
    if (loan.ownerId !== input.ownerId && loan.ownerId !== input.householdId &&
        !(loan.originalSource?.version === "fixed-loan-original-reference/v2" &&
          loan.originalSource.binding.legalOwnerId === loan.ownerId && loan.originalSource.binding.householdId === input.householdId))
      invalid("Loan owner must be within the declared VS4 economic-owner scope", `loans.${loan.id}.ownerId`);
    for (const extra of loan.extraPrincipalPayments ?? []) { if (!extra.amount.isPositive() || !extra.amount.currency.equals(input.baseCurrency) || !extra.amount.amount.fitsScale(input.baseCurrency.minorUnitScale)) invalid("Extra principal must be positive posted Money", `loans.${loan.id}.extraPrincipalPayments.${extra.id}.amount`); if (!isContractualOccurrence(loan, extra.scheduledAt)) invalid("Extra principal must coincide with a contractual debt-service occurrence", `loans.${loan.id}.extraPrincipalPayments.${extra.id}.scheduledAt`); validatePolicy(extra.fundingPolicy, openingState, input.baseCurrency, `loans.${loan.id}.extraPrincipalPayments.${extra.id}.fundingPolicy`); }
    if (new Set((loan.extraPrincipalPayments ?? []).map((extra) => extra.scheduledAt)).size !== (loan.extraPrincipalPayments ?? []).length) invalid("A loan may have at most one extra-principal instruction per occurrence", `loans.${loan.id}.extraPrincipalPayments`);
    validatePrimitiveResume(request, loan);
  }
  if (new Set(stableIds).size !== stableIds.length) invalid("Loan, payment, extra-payment, and primitive identities must be unique", "input.loans");
  const liabilityTargets = input.loans.flatMap((loan) => [loan.principalLiabilityId, loan.interestPayableLiabilityId]); if (new Set(liabilityTargets).size !== liabilityTargets.length) invalid("Each loan balance requires distinct authoritative principal and interest-payable targets", "input.loans");
  for (const period of periods) { const active = input.loans.flatMap((loan) => utcMonthlyOccurrences(loan.paymentSchedule.anchor, period, loan.paymentSchedule.invalidDayPolicy).map((at) => ({ loan, at }))).filter(({ loan }) => openingState.liabilities[loan.principalLiabilityId]!.balance.isPositive() || openingState.liabilities[loan.interestPayableLiabilityId]!.balance.isPositive() || claimsFor(openingState, loan.principalLiabilityId, classification(loan).principalDue).length > 0 || claimsFor(openingState, loan.interestPayableLiabilityId, classification(loan).interestPayable).length > 0); for (let left = 0; left < active.length; left += 1) for (let right = left + 1; right < active.length; right += 1) { const a = active[left]!; const b = active[right]!; if (a.at !== b.at) continue; if (policiesShareSource(a.loan.fundingPolicy, b.loan.fundingPolicy) && a.loan.settlementPriority === b.loan.settlementPriority) invalid("Same-instant required debt service sharing liquidity requires distinct priorities", "input.loans.settlementPriority"); const aExtra = (a.loan.extraPrincipalPayments ?? []).find((extra) => extra.scheduledAt === a.at); const bExtra = (b.loan.extraPrincipalPayments ?? []).find((extra) => extra.scheduledAt === b.at); if (aExtra !== undefined && bExtra !== undefined && policiesShareSource(aExtra.fundingPolicy, bExtra.fundingPolicy) && a.loan.settlementPriority === b.loan.settlementPriority) invalid("Same-instant voluntary prepayments sharing liquidity require distinct priorities", "input.loans.settlementPriority"); } }
};
const totalLiability = (state: AuthoritativeState, loans: readonly FixedAmortizingLoan[], selector: "principal" | "interest", currency: Currency): Money => sumMoney(loans.map((loan) => state.liabilities[selector === "principal" ? loan.principalLiabilityId : loan.interestPayableLiabilityId]!.balance), currency);

const householdDescriptor = (value: Omit<HouseholdWorkDescriptor, "dependsOn" | "traceRefs"> & { readonly dependsOn?: readonly string[] }): HouseholdWorkDescriptor =>
  Object.freeze({ ...value, dependsOn: Object.freeze([...(value.dependsOn ?? [])].sort()), traceRefs: Object.freeze([]) });

const cashConsumes = (policy: FundingPolicy): HouseholdWorkDescriptor["resourceAccesses"] =>
  policy.orderedSources.map((source) => ({ kind: "account_cash", accountId: source.accountId, mode: "consume" }));

const requiredDescriptorId = (context: RunContext, loan: FixedAmortizingLoan, at: Instant): string => {
  const occurrenceIdentity = generatedOccurrenceKey({ scenarioId: context.scenarioId, primitiveInstanceId: loan.primitiveIds.schedule, scheduledAt: at, semanticEffectType: "liability-payment", economicTargetId: loan.principalLiabilityId });
  return `liability-required:${loan.id}:${occurrenceIdentity}`;
};

const extraDescriptorId = (context: RunContext, loan: FixedAmortizingLoan, instruction: ExtraPrincipalPayment, at: Instant): string => {
  const occurrenceIdentity = generatedOccurrenceKey({ scenarioId: context.scenarioId, primitiveInstanceId: instruction.primitiveInstanceId, scheduledAt: at, semanticEffectType: "extra-principal-payment", economicTargetId: loan.principalLiabilityId });
  return `liability-extra:${instruction.id}:${occurrenceIdentity}`;
};

/**
 * Prepares only debt work that is real for the supplied candidate state.
 * Preparation is deliberately read-only: accrual, amortization, funding, and
 * settlement remain in the VS4 executor below and in runVerticalSlice4.
 */
export const prepareVerticalSlice4Period = (
  runContext: RunContext,
  input: VerticalSlice4Input,
  period: Period,
  currentState: AuthoritativeState,
  currentPrimitiveState: PrimitiveRuntimeStateStore = {},
  summary?: SummaryOperationSink,
): PreparedVerticalSlice4Period => {
  const scopedContext = Object.freeze({ ...runContext, simulationStart: period.start, simulationEnd: period.end });
  const request: VerticalSlice4RunInput = { runContext: scopedContext, openingState: currentState, input, months: 1, primitiveState: currentPrimitiveState };
  const primitiveState = createPrimitiveRuntimeStateStore(currentPrimitiveState);
  validate({ ...request, primitiveState }, [period]);
  const operations: PreparedVerticalSlice4Operation[] = [];
  const traceRefs = evidenceBuffer<CalculationTraceRef>(summary, ref => summary?.traces([ref]));
  for (const loan of input.loans) {
    const principal = currentState.liabilities[loan.principalLiabilityId]!.balance;
    const interest = currentState.liabilities[loan.interestPayableLiabilityId]!.balance;
    const hasOutstandingClaims = claimsFor(currentState, loan.principalLiabilityId, classification(loan).principalDue).length > 0 || claimsFor(currentState, loan.interestPayableLiabilityId, classification(loan).interestPayable).length > 0;
    if (!principal.isPositive() && !interest.isPositive() && !hasOutstandingClaims) continue;
    for (const at of utcMonthlyOccurrences(loan.paymentSchedule.anchor, period, loan.paymentSchedule.invalidDayPolicy)) {
      const occurrenceIdentity = generatedOccurrenceKey({ scenarioId: scopedContext.scenarioId, primitiveInstanceId: loan.primitiveIds.schedule, scheduledAt: at, semanticEffectType: "liability-payment", economicTargetId: loan.principalLiabilityId });
      const id = requiredDescriptorId(scopedContext, loan, at);
      const descriptor = householdDescriptor({ id, domain: "liabilities", operationClass: "liability_required_service", sequencingInstant: at, resourceAccesses: cashConsumes(loan.fundingPolicy), primitiveInstanceId: loan.primitiveIds.schedule, occurrenceIdentity });
      operations.push({ kind: "required_service", descriptor, loan, scheduledAt: at });
      traceRefs.push(...refs(loan, at));
      const extra = (loan.extraPrincipalPayments ?? []).find((item) => item.scheduledAt === at);
      const extraOccurrenceIdentity = extra === undefined ? undefined : generatedOccurrenceKey({ scenarioId: scopedContext.scenarioId, primitiveInstanceId: extra.primitiveInstanceId, scheduledAt: at, semanticEffectType: "extra-principal-payment", economicTargetId: loan.principalLiabilityId });
      const alreadyApplied = extraOccurrenceIdentity !== undefined && currentState.identities.generatedOccurrenceKeys.includes(extraOccurrenceIdentity);
      if (extra !== undefined && principal.isPositive() && !alreadyApplied) {
        const extraDescriptor = householdDescriptor({ id: extraDescriptorId(scopedContext, loan, extra, at), domain: "liabilities", operationClass: "liability_extra_principal", sequencingInstant: at, dependsOn: [id], resourceAccesses: cashConsumes(extra.fundingPolicy), primitiveInstanceId: extra.primitiveInstanceId, occurrenceIdentity: extraOccurrenceIdentity! });
        operations.push({ kind: "extra_principal", descriptor: extraDescriptor, loan, instruction: extra, scheduledAt: at });
      }
    }
  }
  const byInstant = new Map<Instant, PreparedVerticalSlice4Operation[]>();
  for (const operation of operations) byInstant.set(operation.scheduledAt, [...(byInstant.get(operation.scheduledAt) ?? []), operation]);
  const descriptors = new Map(operations.map((operation) => [operation.descriptor.id, operation.descriptor]));
  for (const extra of operations.filter((operation): operation is Extract<PreparedVerticalSlice4Operation, { readonly kind: "extra_principal" }> => operation.kind === "extra_principal")) {
    const requiredIds = operations.filter(operation => operation.kind === "required_service" && operation.scheduledAt === extra.scheduledAt &&
      (operation.loan === extra.loan || (operation.loan.originalSource?.version !== "fixed-loan-original-reference/v2" &&
        extra.loan.originalSource?.version !== "fixed-loan-original-reference/v2"))).map(operation => operation.descriptor.id);
    descriptors.set(extra.descriptor.id, householdDescriptor({ ...descriptors.get(extra.descriptor.id)!, dependsOn: [...descriptors.get(extra.descriptor.id)!.dependsOn, ...requiredIds] }));
  }
  for (const instantOperations of byInstant.values()) for (const phase of ["required_service", "extra_principal"] as const) {
    const phaseOperations = instantOperations.filter(operation => operation.kind === phase &&
      operation.loan.originalSource?.version !== "fixed-loan-original-reference/v2").sort((left, right) => {
      const priority = right.loan.settlementPriority - left.loan.settlementPriority;
      return priority || left.descriptor.id.localeCompare(right.descriptor.id);
    });
    for (let index = 1; index < phaseOperations.length; index += 1) {
      const previous = phaseOperations[index - 1]!;
      const current = phaseOperations[index]!;
      if (policiesShareSource(previous.kind === "required_service" ? previous.loan.fundingPolicy : previous.instruction.fundingPolicy, current.kind === "required_service" ? current.loan.fundingPolicy : current.instruction.fundingPolicy)) {
        descriptors.set(current.descriptor.id, householdDescriptor({ ...descriptors.get(current.descriptor.id)!, dependsOn: [...descriptors.get(current.descriptor.id)!.dependsOn, previous.descriptor.id] }));
      }
    }
  }
  const prepared = operations.map(operation => {
    const descriptor = prepareFixedLoanBankSequence(operation.loan.originalSource, descriptors.get(operation.descriptor.id)!,
      currentState.liabilities[operation.loan.principalLiabilityId]!.balance, runContext);
    return Object.freeze({ ...operation, descriptor });
  });
  return Object.freeze({ period: Object.freeze({ ...period }), state: currentState, primitiveState, descriptors: Object.freeze(prepared.map((operation) => operation.descriptor)), operations: Object.freeze(prepared), traceRefs: Object.freeze(mergeTraceRefs(traceRefs) ?? []) });
};

/** Executes one prepared VS4 operation against a shared household candidate. */
type DebtCandidate = { readonly state: AuthoritativeState; readonly primitiveState: PrimitiveRuntimeStateStore };
export type CompactLoanBalance = Pick<LiabilityPeriodResult, "loanId" | "scheduledAt" | "openingPrincipal" | "endingPrincipal" | "outstandingInterest" | "scheduledFundingStatus">;
export type DebtOperationSummary = Pick<VerticalSlice4PeriodResult, "interestExpense" | "constraintOutcomes" | "liquidityShortfalls" | "diagnostics"> & { readonly balances: readonly CompactLoanBalance[] };
export function executePreparedVerticalSlice4Operation(prepared: PreparedVerticalSlice4Period, operation: PreparedVerticalSlice4Operation, state: AuthoritativeState, primitiveState: PrimitiveRuntimeStateStore, input: VerticalSlice4Input, runContext: RunContext): ExecutedVerticalSlice4Operation;
export function executePreparedVerticalSlice4Operation(prepared: PreparedVerticalSlice4Period, operation: PreparedVerticalSlice4Operation, state: AuthoritativeState, primitiveState: PrimitiveRuntimeStateStore, input: VerticalSlice4Input, runContext: RunContext, summary: SummaryOperationSink): DebtCandidate & { readonly summary?: DebtOperationSummary };
export function executePreparedVerticalSlice4Operation(
  prepared: PreparedVerticalSlice4Period,
  operation: PreparedVerticalSlice4Operation,
  state: AuthoritativeState,
  primitiveState: PrimitiveRuntimeStateStore,
  input: VerticalSlice4Input,
  runContext: RunContext,
  summary?: SummaryOperationSink,
): ExecutedVerticalSlice4Operation | (DebtCandidate & { readonly summary?: DebtOperationSummary }) {
  observeFixedLoanBankSequence(operation.descriptor);
  if (operation.kind === "required_service") {
    const filteredLoan: FixedAmortizingLoan = { ...operation.loan, extraPrincipalPayments: [] };
    const request: VerticalSlice4RunInput = {
      runContext: Object.freeze({ ...runContext, simulationStart: prepared.period.start, simulationEnd: prepared.period.end }),
      openingState: state,
      primitiveState,
      input: Object.freeze({ ...input, loans: Object.freeze([operation.loan]) }),
      months: 1,
    };
    const selected = { ...prepared, operations: [{ ...operation, loan: filteredLoan }] };
    if (summary !== undefined) return executeLoanPeriodCandidate(request, prepared.period, state, primitiveState, selected, summary);
    const result = executeLoanPeriodCandidate(request, prepared.period, state, primitiveState, selected);
    const period = result.period;
    return Object.freeze({ state: result.state, primitiveState: result.primitiveState, period, transactions: period.transactions, recognitions: period.recognitions, settlementProposals: period.settlementProposals, settlements: period.settlements, effects: period.effects, constraintOutcomes: period.constraintOutcomes, liquidityShortfalls: period.liquidityShortfalls, diagnostics: period.diagnostics, traceRefs: period.traceRefs });
  }

  const candidateState = cloneAuthoritativeState(state);
  const traceRefs = refs(operation.loan, operation.scheduledAt);
  const occurrenceId = operation.descriptor.occurrenceIdentity!;
  if (candidateState.identities.generatedOccurrenceKeys.includes(occurrenceId)) return Object.freeze({ state: candidateState, primitiveState, transactions: Object.freeze([]), recognitions: Object.freeze([]), settlementProposals: Object.freeze([]), settlements: Object.freeze([]), effects: Object.freeze([]), constraintOutcomes: Object.freeze([]), liquidityShortfalls: Object.freeze([]), diagnostics: Object.freeze([]), traceRefs });
  const requiredOccurrence = generatedOccurrenceKey({ scenarioId: runContext.scenarioId, primitiveInstanceId: operation.loan.primitiveIds.schedule, scheduledAt: operation.scheduledAt, semanticEffectType: "liability-payment", economicTargetId: operation.loan.principalLiabilityId });
  if (!candidateState.identities.generatedOccurrenceKeys.includes(requiredOccurrence) ||
      claimsFor(candidateState, operation.loan.principalLiabilityId, classification(operation.loan).principalDue).length > 0 ||
      claimsFor(candidateState, operation.loan.interestPayableLiabilityId, classification(operation.loan).interestPayable).length > 0) {
    return Object.freeze({ state: candidateState, primitiveState, transactions: Object.freeze([]), recognitions: Object.freeze([]), settlementProposals: Object.freeze([]), settlements: Object.freeze([]), effects: Object.freeze([]), constraintOutcomes: Object.freeze([]), liquidityShortfalls: Object.freeze([]), diagnostics: Object.freeze([]), traceRefs });
  }
  const principal = candidateState.liabilities[operation.loan.principalLiabilityId]!.balance;
  if (!principal.isPositive()) return Object.freeze({ state: candidateState, primitiveState, transactions: Object.freeze([]), recognitions: Object.freeze([]), settlementProposals: Object.freeze([]), settlements: Object.freeze([]), effects: Object.freeze([]), constraintOutcomes: Object.freeze([]), liquidityShortfalls: Object.freeze([]), diagnostics: Object.freeze([]), traceRefs });
  const amount = operation.instruction.amount.compare(principal) > 0 ? principal : operation.instruction.amount;
  if (!amount.isPositive()) return Object.freeze({ state: candidateState, primitiveState, transactions: Object.freeze([]), recognitions: Object.freeze([]), settlementProposals: Object.freeze([]), settlements: Object.freeze([]), effects: Object.freeze([]), constraintOutcomes: Object.freeze([]), liquidityShortfalls: Object.freeze([]), diagnostics: Object.freeze([]), traceRefs });
  const provenanceValue: FactProvenance = createFactProvenance({ factKind: "model_generated", sourceType: "model", sourceId: operation.instruction.primitiveInstanceId, effectiveAt: operation.scheduledAt, generatedOccurrenceKey: occurrenceId });
  const right = createRight({ id: claimId(`right:extra-principal:${operation.instruction.id}:${operation.scheduledAt}`), category: classification(operation.loan).extraOption, originatingRecognitionId: recognitionId(`recognition:extra-principal-option:${operation.instruction.id}:${operation.scheduledAt}`), economicOwnerId: operation.loan.ownerId, balanceEntityId: operation.loan.principalLiabilityId, originalAmount: amount, recognizedAt: operation.scheduledAt, dueAt: operation.scheduledAt, traceRefs }, authoritativeClaimHistory(candidateState));
  const proposal = createSettlementProposal({ id: settlementProposalId(`proposal:${right.id}`), claimId: right.id, requestedAmount: amount, requestedAt: operation.scheduledAt, fundingPolicyId: operation.instruction.fundingPolicy.id, provenance: provenanceValue, traceRefs }, right);
  const boundOriginal = operation.loan.originalSource?.version === "fixed-loan-original-reference/v2"
    ? qualifyFixedLoanExtra(operation.loan, input, runContext, operation.instruction) : undefined;
  const debit = fixedLoanFundingBalances(candidateState, balances(candidateState), boundOriginal, operation.descriptor.id, amount);
  const funding = resolveAllOrNothingFunding(fundingConstraintId(`${classification(operation.loan).identityPrefix}-extra:${operation.instruction.id}:${operation.scheduledAt}`), [{ proposal, claim: right }], operation.instruction.fundingPolicy, debit.balances, operation.scheduledAt);
  const outcomes = [funding.outcome];
  const shortfalls: VerticalSlice4LiquidityShortfall[] = funding.liquidityShortfall === undefined ? [] : [{ ...funding.liquidityShortfall, origin: "extra_principal" }];
  const diagnostics: ValidationIssue[] = funding.liquidityShortfall === undefined ? [] : [validationIssue({ severity: "warning", code: debit.debitDenied ? "FIXED_LOAN_DEBIT_PERMISSION_DENIED" : issueCodes.liquidityShortfall, message: debit.debitDenied ? "Independent BANK authorization for optional extra principal is unavailable." : `Voluntary extra principal could not be funded for instruction ${operation.instruction.id}`, entityType: "funding_constraint", entityId: funding.outcome.constraintId, relatedIds: [operation.instruction.fundingPolicy.id] })];
  if (funding.liquidityShortfall !== undefined) return Object.freeze({ state: candidateState, primitiveState, transactions: Object.freeze([]), recognitions: Object.freeze([]), settlementProposals: Object.freeze([proposal]), settlements: Object.freeze([]), effects: Object.freeze([]), constraintOutcomes: Object.freeze(outcomes), liquidityShortfalls: Object.freeze(shortfalls), diagnostics: Object.freeze(diagnostics), traceRefs });
  const resolvedFunding = resolveFunding(proposal, right, operation.instruction.fundingPolicy, balances(candidateState), operation.scheduledAt);
  const acceptedFunding = isAcceptedFundingResolution(resolvedFunding) ? resolvedFunding : periodFailure("Accepted prepayment constraint did not produce accepted funding", operation.instruction.id);
  const recognition = createRecognitionFact({ id: recognitionId(`recognition:extra-principal-option:${operation.instruction.id}:${operation.scheduledAt}`), category: classification(operation.loan).extraOption, amount, recognizedAt: operation.scheduledAt, sourceOccurrenceKey: occurrenceId, provenance: provenanceValue, traceRefs }, candidateState.identities.recognitionIds);
  registerAuthoritativeIdentity(candidateState.identities, "generatedOccurrenceKeys", occurrenceId); registerAuthoritativeIdentity(candidateState.identities, "recognitionIds", recognition.id);
  candidateState.obligations[right.id] = right;
  const settlement = createSettlement({ id: settlementId(`settlement:${right.id}`), settledAt: operation.scheduledAt, provenance: provenanceValue, traceRefs }, acceptedFunding, right, candidateState.identities.settlementIds);
  registerAuthoritativeIdentity(candidateState.identities, "settlementIds", settlement.id); candidateState.obligations[right.id] = applySettlement(right, settlement) as Right;
  const isAccepted = acceptedFunding;
  const effects = [createSemanticEffect({ id: semanticEffectId(`effect:${recognition.id}`), kind: "recognition", category: classification(operation.loan).extraOption, amount, occurredAt: operation.scheduledAt, sourceOccurrenceKey: occurrenceId, recognitionId: recognition.id, provenance: provenanceValue, traceRefs }), createSemanticEffect({ id: semanticEffectId(`effect:${right.id}`), kind: "claim", category: classification(operation.loan).extraOption, amount, occurredAt: operation.scheduledAt, sourceOccurrenceKey: occurrenceId, recognitionId: recognition.id, claimId: right.id, provenance: provenanceValue, traceRefs }), createSemanticEffect({ id: semanticEffectId(`effect:${settlement.id}`), kind: "settlement", category: classification(operation.loan).extraOption, amount: settlement.amount, occurredAt: operation.scheduledAt, sourceOccurrenceKey: occurrenceId, claimId: settlement.claimId, settlementId: settlement.id, provenance: provenanceValue, traceRefs })];
  const extraTx = transaction(`tx:extra-principal:${operation.instruction.id}:${operation.scheduledAt}`, operation.scheduledAt, classification(operation.loan).extraPayment, [{ posting: "debit", type: "liability", amount: settlement.amount, entityId: operation.loan.principalLiabilityId }, ...isAccepted.fundingAllocations.map((allocation): AccountingLegDraft => ({ posting: "credit", type: "cash", amount: allocation.amount, accountId: allocation.accountId, cashFlowClass: "financing" }))], traceRefs);
  const original = boundOriginal ?? qualifyFixedLoanExtra(operation.loan, input, runContext, operation.instruction);
  postFixedLoanJournal(candidateState, extraTx, prepared.period, runContext, original, right, { kind: "extra_principal", occurrenceId, settlement });
  if (summary !== undefined) {
    summary.transaction(extraTx);
    for (const effect of effects) summary.traces(effect.traceRefs ?? []);
    return Object.freeze({ state: candidateState, primitiveState });
  }
  return Object.freeze({ state: candidateState, primitiveState, transactions: Object.freeze([extraTx]), recognitions: Object.freeze([recognition]), settlementProposals: Object.freeze([proposal]), settlements: Object.freeze([settlement]), effects: Object.freeze(effects), constraintOutcomes: Object.freeze(outcomes), liquidityShortfalls: Object.freeze([]), diagnostics: Object.freeze([]), traceRefs });
}

/** Executes every prepared VS4 operation in dependency order for one period. */
const executePreparedVerticalSlice4PeriodCandidate = (
  prepared: PreparedVerticalSlice4Period,
  state: AuthoritativeState,
  primitiveState: PrimitiveRuntimeStateStore,
  input: VerticalSlice4Input,
  runContext: RunContext,
): { readonly state: AuthoritativeState; readonly primitiveState: PrimitiveRuntimeStateStore; readonly period: VerticalSlice4PeriodResult } => {
  if (prepared.operations.some(operation => operation.loan.originalSource?.version === "fixed-loan-original-reference/v2")) {
    const plan = buildHouseholdScheduledPlan(prepared.descriptors, undefined);
    if (plan.status === "invalid_model") throw new ValidationError(plan.diagnostics);
    const reaches = indexReachability(plan.value.dependencies);
    for (const at of new Set(prepared.descriptors.map(descriptor => descriptor.sequencingInstant)))
      assertConsumerDebtContention(prepared.descriptors.filter(descriptor => descriptor.sequencingInstant === at), reaches);
  }
  let finalState = state;
  let finalPrimitiveState = primitiveState;
  const executed = new Set<string>();
  const requiredResults = new Map<string, MutableLiabilityResult>();
  const transactions: AccountingTransaction[] = []; const recognitions: RecognitionFact[] = []; const proposals: SettlementProposal[] = []; const settlements: Settlement[] = []; const effects: SemanticEffect[] = []; const outcomes: VerticalSlice4ConstraintOutcome[] = []; const shortfalls: VerticalSlice4LiquidityShortfall[] = []; const diagnostics: ValidationIssue[] = []; const traceRefs: CalculationTraceRef[] = [...prepared.traceRefs];
  let interestExpense = Money.zero(input.baseCurrency); let principalReduction = Money.zero(input.baseCurrency);
  while (executed.size < prepared.operations.length) {
    const next = prepared.operations.filter((operation) => !executed.has(operation.descriptor.id) && operation.descriptor.dependsOn.every((dependency) => executed.has(dependency))).sort((left, right) => left.scheduledAt.localeCompare(right.scheduledAt) || (left.kind === right.kind ? left.descriptor.id.localeCompare(right.descriptor.id) : left.kind === "required_service" ? -1 : 1))[0];
    if (next === undefined) throw new ValidationError([{ severity: "error", code: issueCodes.verticalSlice4InputInvalid, message: "Prepared VS4 operation dependencies contain a cycle", entityType: "vertical_slice_4", fieldPath: "input" }]);
    if (next.kind === "extra_principal") {
      const required = prepared.operations.find((operation) => operation.kind === "required_service" && operation.loan.id === next.loan.id && operation.scheduledAt === next.scheduledAt);
      const requiredResult = required === undefined ? undefined : requiredResults.get(required.descriptor.id);
      if (requiredResult?.scheduledFundingStatus !== "fully_satisfied") { executed.add(next.descriptor.id); continue; }
    }
    const principalBeforeOperation = next.kind === "extra_principal" ? finalState.liabilities[next.loan.principalLiabilityId]!.balance : undefined;
    const result = executePreparedVerticalSlice4Operation(prepared, next, finalState, finalPrimitiveState, input, runContext);
    finalState = result.state; finalPrimitiveState = result.primitiveState; transactions.push(...result.transactions); recognitions.push(...result.recognitions); proposals.push(...result.settlementProposals); settlements.push(...result.settlements); effects.push(...result.effects); outcomes.push(...result.constraintOutcomes); shortfalls.push(...result.liquidityShortfalls); diagnostics.push(...result.diagnostics); traceRefs.push(...result.traceRefs);
    if (result.period !== undefined) { const liability = result.period.liabilities[0]; if (liability !== undefined) { requiredResults.set(next.descriptor.id, { ...liability }); interestExpense = interestExpense.plus(result.period.interestExpense); principalReduction = principalReduction.plus(result.period.principalReduction); } }
    if (next.kind === "extra_principal") {
      const required = prepared.operations.find(operation => operation.kind === "required_service" &&
        operation.loan.id === next.loan.id && operation.scheduledAt === next.scheduledAt);
      const requiredResult = required === undefined ? undefined : requiredResults.get(required.descriptor.id);
      const paid = principalBeforeOperation!.minus(finalState.liabilities[next.loan.principalLiabilityId]!.balance);
      if (requiredResult !== undefined) {
        const status = result.constraintOutcomes[0]?.status ?? (paid.isPositive() ? "fully_satisfied" : undefined);
        if (status !== undefined) requiredResult.extraFundingStatus = status;
        if (paid.isPositive()) {
          requiredResult.extraPrincipalPaid = requiredResult.extraPrincipalPaid.plus(paid);
          requiredResult.endingPrincipal = finalState.liabilities[next.loan.principalLiabilityId]!.balance;
          principalReduction = principalReduction.plus(paid);
        }
      }
    }
    executed.add(next.descriptor.id);
  }
  const liabilities = [...requiredResults.values()].map((item) => Object.freeze({ ...item }));
  const period: VerticalSlice4PeriodResult = Object.freeze({ period: Object.freeze({ ...prepared.period }), liabilities: Object.freeze(liabilities), interestExpense, principalReduction, endingPrincipal: totalLiability(finalState, input.loans, "principal", input.baseCurrency), outstandingInterest: totalLiability(finalState, input.loans, "interest", input.baseCurrency), transactions: Object.freeze(transactions), recognitions: Object.freeze(recognitions), settlementProposals: Object.freeze(proposals), settlements: Object.freeze(settlements), effects: Object.freeze(effects), constraintOutcomes: Object.freeze(outcomes), liquidityShortfalls: Object.freeze(shortfalls), statements: deriveStatements(finalState, transactions, input.baseCurrency), diagnostics: Object.freeze(diagnostics), traceRefs: Object.freeze(mergeTraceRefs(traceRefs) ?? []) });
  return Object.freeze({ state: finalState, primitiveState: finalPrimitiveState, period });
};

export const executePreparedVerticalSlice4Period = (...args: Parameters<typeof executePreparedVerticalSlice4PeriodCandidate>) => {
  const result = executePreparedVerticalSlice4PeriodCandidate(...args);
  observeAuthoritativeSourceHistory(result.state, args[4]);
  return result;
};

/** A sufficient all-orders first-source funding margin, using shared financial rules. */
export const guaranteedFirstSourceRequiredService = (
  operation: PreparedVerticalSlice4Operation, state: AuthoritativeState,
  primitiveState: PrimitiveRuntimeStateStore,
): boolean => {
  if (operation.kind !== "required_service" || operation.loan.originalSource !== undefined) return false;
  const loan = operation.loan;
  if (loan.fundingPolicy.allowPartial || loan.fundingPolicy.insufficientFundsBehavior !== "unfunded" || loan.partialPaymentPolicy !== "all_or_nothing") return false;
  const first = loan.fundingPolicy.orderedSources[0];
  if (first === undefined) return false;
  const principal = state.liabilities[loan.principalLiabilityId]!.balance;
  const prior = primitiveState[loan.primitiveIds.amortization];
  const evaluations = prior?.primitiveId === "P22" ? prior.state.evaluations : 0;
  if (principal.isPositive() && evaluations >= loan.totalPayments) return false;
  const currency = principal.currency;
  const interest = principal.isPositive() ? mortgageInterest(principal, loan.annualRate, loan.postingRounding) : Money.zero(currency);
  const payment = prior?.primitiveId === "P22" && prior.state.contractualPayment !== undefined
    ? prior.state.contractualPayment : fixedMortgagePayment(loan.originalPrincipal, loan.annualRate, loan.totalPayments, loan.postingRounding);
  if (payment.compare(interest) < 0) return false;
  const principalDue = claimTotal(claimsFor(state, loan.principalLiabilityId, classification(loan).principalDue), currency);
  const interestDue = claimTotal(claimsFor(state, loan.interestPayableLiabilityId, classification(loan).interestPayable), currency);
  // A sufficient upper bound uses the same posted interest/payment rules as
  // P24/P22. Final service may request the whole remaining principal. Earlier
  // service is capped by contractual principal; existing claims are included.
  const proposed = evaluations + 1 === loan.totalPayments ? principal : payment.minus(interest);
  const principalBound = proposed.compare(principal) > 0 ? principal : proposed;
  const upperBound = principalDue.plus(principalBound).plus(interestDue).plus(interest);
  return state.accounts[first.accountId]!.cash.compare(upperBound) >= 0;
};

/**
 * A sufficient domain certificate, never a conservative rejection. Existing
 * claims provide a lower bound at any supported nonnegative rate. With a zero
 * rate, P22's shared contractual payment supplies an additional principal bound.
 * More complicated funded/partial/source-allocation cases use exact search.
 */
export const guaranteedUnfundedRequiredServicePool = (
  operation: PreparedVerticalSlice4Operation, state: AuthoritativeState,
  primitiveState: PrimitiveRuntimeStateStore,
): readonly AccountId[] | undefined => {
  if (operation.kind !== "required_service" || operation.loan.originalSource !== undefined) return undefined;
  const loan = operation.loan;
  if (loan.fundingPolicy.allowPartial || loan.fundingPolicy.insufficientFundsBehavior !== "unfunded" || loan.partialPaymentPolicy !== "all_or_nothing") return undefined;
  const accounts = [...new Set(loan.fundingPolicy.orderedSources.map(source => source.accountId))];
  const principal = state.liabilities[loan.principalLiabilityId]!.balance;
  const currency = principal.currency;
  const liquidity = accounts.reduce((sum, id) => sum.plus(state.accounts[id]!.cash), Money.zero(currency));
  const principalDue = claimTotal(claimsFor(state, loan.principalLiabilityId, classification(loan).principalDue), currency);
  const interestDue = claimTotal(claimsFor(state, loan.interestPayableLiabilityId, classification(loan).interestPayable), currency);
  let principalBound = principalDue;
  if (loan.annualRate.value.isZero() && principal.isPositive()) {
    const prior = primitiveState[loan.primitiveIds.amortization];
    if (prior?.primitiveId === "P22" && prior.state.evaluations >= loan.totalPayments) return undefined;
    const payment = prior?.primitiveId === "P22" && prior.state.contractualPayment !== undefined
      ? prior.state.contractualPayment : fixedMortgagePayment(loan.originalPrincipal, loan.annualRate, loan.totalPayments, loan.postingRounding);
    const bounded = payment.compare(principal) > 0 ? principal : payment;
    if (bounded.compare(principalBound) > 0) principalBound = bounded;
  }
  return principalBound.plus(interestDue).compare(liquidity) > 0 ? Object.freeze(accounts) : undefined;
};

/** Shared debt financial evaluator; no nested run metadata or forecast fingerprint. */
function executeLoanPeriodCandidate(request: VerticalSlice4RunInput, period: Period, state: AuthoritativeState, primitiveState: PrimitiveRuntimeStateStore, prepared: PreparedVerticalSlice4Period): DebtCandidate & { readonly period: VerticalSlice4PeriodResult };
function executeLoanPeriodCandidate(request: VerticalSlice4RunInput, period: Period, state: AuthoritativeState, primitiveState: PrimitiveRuntimeStateStore, prepared: PreparedVerticalSlice4Period, summary: SummaryOperationSink): DebtCandidate & { readonly summary: DebtOperationSummary };
function executeLoanPeriodCandidate(
  request: VerticalSlice4RunInput,
  period: Period,
  state: AuthoritativeState,
  primitiveState: PrimitiveRuntimeStateStore,
  prepared: PreparedVerticalSlice4Period,
  summary?: SummaryOperationSink,
): DebtCandidate & { readonly period?: VerticalSlice4PeriodResult; readonly summary?: DebtOperationSummary } {
    const candidateState = cloneAuthoritativeState(state); let candidatePrimitiveState = createPrimitiveRuntimeStateStore(primitiveState); const loanResults: MutableLiabilityResult[] = []; const transactions = evidenceBuffer<AccountingTransaction>(summary, value => summary?.transaction(value)); const recognitions = evidenceBuffer<RecognitionFact>(summary); const proposals = evidenceBuffer<SettlementProposal>(summary); const settlements = evidenceBuffer<Settlement>(summary); const effects = evidenceBuffer<SemanticEffect>(summary, value => summary?.traces(value.traceRefs ?? [])); const outcomes: VerticalSlice4ConstraintOutcome[] = []; const shortfalls: VerticalSlice4LiquidityShortfall[] = []; const diagnostics: ValidationIssue[] = []; const periodRefs = evidenceBuffer<CalculationTraceRef>(summary, ref => summary?.traces([ref])); const compactBalances: CompactLoanBalance[] = []; let interestExpense = Money.zero(request.input.baseCurrency); let principalReduction = Money.zero(request.input.baseCurrency);
    const active = prepared.operations.filter((operation): operation is Extract<PreparedVerticalSlice4Operation, { readonly kind: "required_service" }> => operation.kind === "required_service").map((operation) => ({ loan: operation.loan, at: operation.scheduledAt }));
    const instants = [...new Set(active.map((item) => item.at))].sort();
    for (const at of instants) {
      const requiredAt = active.filter((item) => item.at === at).sort((left, right) => right.loan.settlementPriority - left.loan.settlementPriority || left.loan.id.localeCompare(right.loan.id)); const pendingExtras: PendingExtra[] = [];
      for (const { loan } of requiredAt) {
        const openingPrincipal = candidateState.liabilities[loan.principalLiabilityId]!.balance; const traceRefs = refs(loan, at); const occurrenceId = generatedOccurrenceKey({ scenarioId: request.runContext.scenarioId, primitiveInstanceId: loan.primitiveIds.schedule, scheduledAt: at, semanticEffectType: "liability-payment", economicTargetId: loan.principalLiabilityId }); const generatedProvenance = provenance(loan, at, occurrenceId); registerAuthoritativeIdentity(candidateState.identities, "generatedOccurrenceKeys", occurrenceId); periodRefs.push(...traceRefs);
        const priorAmortization = candidatePrimitiveState[loan.primitiveIds.amortization]; const evaluations = priorAmortization?.primitiveId === "P22" ? priorAmortization.state.evaluations : 0; let currentInterest = Money.zero(request.input.baseCurrency);
        if (openingPrincipal.isPositive() && evaluations >= loan.totalPayments) invalid("Post-maturity interest/default servicing is unsupported by PR 10", `loans.${loan.id}`, true);
        if (openingPrincipal.isPositive()) { const p24Work: PeriodWork[] = [{ id: `accrual:${loan.id}:${at}`, kind: "primitive", request: { primitiveId: "P24", input: { balance: openingPrincipal, rate: loan.annualRate }, parameters: { temporal: { measurement: "occurrence_based", contractualPeriod: "monthly", rateBasis: "nominal_annual_12", calendar: "utc", stubPeriodPolicy: "reject", dayCountConvention: "none", capitalization: "none" }, postingRounding: loan.postingRounding }, context: { evaluationInstant: at, scenarioId: request.runContext.scenarioId, primitiveInstanceId: loan.primitiveIds.accrual, economicTargetId: loan.principalLiabilityId, semanticEffectType: "interest-accrual", traceRefs } } }]; const p24 = executePeriodWorkCandidate({ period, runContext: request.runContext, openingState: candidateState, primitiveState: candidatePrimitiveState, work: p24Work }); candidatePrimitiveState = p24.primitiveState; currentInterest = (p24.primitiveOutputs[0]!.output as { readonly accruedAmount: Money }).accruedAmount; }
        const extraInstruction = (loan.extraPrincipalPayments ?? []).find((extra) => extra.scheduledAt === at && !candidateState.identities.generatedOccurrenceKeys.includes(generatedOccurrenceKey({ scenarioId: request.runContext.scenarioId, primitiveInstanceId: extra.primitiveInstanceId, scheduledAt: at, semanticEffectType: "extra-principal-payment", economicTargetId: loan.principalLiabilityId }))); let contractualPayment = priorAmortization?.primitiveId === "P22" && priorAmortization.state.contractualPayment !== undefined ? priorAmortization.state.contractualPayment : fixedMortgagePayment(loan.originalPrincipal, loan.annualRate, loan.totalPayments, loan.postingRounding); let scheduledPrincipalProposed = Money.zero(request.input.baseCurrency); let extraPrincipalProposed = Money.zero(request.input.baseCurrency);
        if (openingPrincipal.isPositive() && evaluations < loan.totalPayments) { const p22Work: PeriodWork[] = [{ id: `amortization:${loan.id}:${at}`, kind: "primitive", request: { primitiveId: "P22", input: { openingPrincipal, currentInterest, ...(extraInstruction === undefined ? {} : { extraPrincipal: extraInstruction.amount }) }, parameters: { originalPrincipal: loan.originalPrincipal, annualRate: loan.annualRate, totalPayments: loan.totalPayments, postingRounding: loan.postingRounding }, context: { evaluationInstant: at, scenarioId: request.runContext.scenarioId, primitiveInstanceId: loan.primitiveIds.amortization, economicTargetId: loan.principalLiabilityId, semanticEffectType: "amortization", traceRefs } } }]; const p22 = executePeriodWorkCandidate({ period, runContext: request.runContext, openingState: candidateState, primitiveState: candidatePrimitiveState, work: p22Work }); candidatePrimitiveState = p22.primitiveState; const proposal = p22.primitiveOutputs[0]!.output as { readonly contractualPayment: Money; readonly scheduledPrincipalProposed: Money; readonly extraPrincipalProposed: Money }; contractualPayment = proposal.contractualPayment; scheduledPrincipalProposed = proposal.scheduledPrincipalProposed; extraPrincipalProposed = proposal.extraPrincipalProposed; }
        const priorPrincipalDue = claimTotal(claimsFor(candidateState, loan.principalLiabilityId, classification(loan).principalDue), request.input.baseCurrency); const unrepresentedPrincipal = openingPrincipal.minus(priorPrincipalDue); const newlyDuePrincipal = scheduledPrincipalProposed.compare(unrepresentedPrincipal) > 0 ? unrepresentedPrincipal : scheduledPrincipalProposed;
        const original = loan.originalSource === undefined ? undefined : qualifyCalculatedFixedLoanService(loan.originalSource, request.runContext, at, request.input, loan, {
          contractualPayment, currentInterest, extraInstruction: request.input.loans.find(item => item.id === loan.id)?.extraPrincipalPayments?.find(item => item.scheduledAt === at),
          principalDue: priorPrincipalDue.plus(newlyDuePrincipal),
          interestDue: claimTotal(claimsFor(candidateState, loan.interestPayableLiabilityId, classification(loan).interestPayable), request.input.baseCurrency).plus(currentInterest),
        });
        if (currentInterest.isPositive()) { const recognition = createRecognitionFact({ id: recognitionId(`recognition:${classification(loan).identityPrefix}-interest:${loan.id}:${at}`), category: classification(loan).interestExpense, amount: currentInterest, recognizedAt: at, sourceOccurrenceKey: occurrenceId, provenance: generatedProvenance, traceRefs }, candidateState.identities.recognitionIds); registerAuthoritativeIdentity(candidateState.identities, "recognitionIds", recognition.id); recognitions.push(recognition); const obligation = createObligation({ id: claimId(`obligation:${classification(loan).identityPrefix}-interest:${loan.id}:${at}`), category: classification(loan).interestPayable, originatingRecognitionId: recognition.id, economicOwnerId: loan.ownerId, balanceEntityId: loan.interestPayableLiabilityId, originalAmount: currentInterest, recognizedAt: at, dueAt: at, traceRefs }, authoritativeClaimHistory(candidateState)); candidateState.obligations[obligation.id] = obligation; effects.push(createSemanticEffect({ id: semanticEffectId(`effect:${recognition.id}`), kind: "recognition", category: classification(loan).interestExpense, amount: currentInterest, occurredAt: at, sourceOccurrenceKey: occurrenceId, recognitionId: recognition.id, provenance: generatedProvenance, traceRefs }), createSemanticEffect({ id: semanticEffectId(`effect:${obligation.id}`), kind: "claim", category: classification(loan).interestPayable, amount: currentInterest, occurredAt: at, sourceOccurrenceKey: occurrenceId, recognitionId: recognition.id, claimId: obligation.id, provenance: generatedProvenance, traceRefs })); const recognitionTx = transaction(`tx:recognition:${classification(loan).identityPrefix}-interest:${loan.id}:${at}`, at, classification(loan).interestRecognition, [{ posting: "debit", type: "expense", amount: currentInterest }, { posting: "credit", type: "liability", amount: currentInterest, entityId: loan.interestPayableLiabilityId }], traceRefs); postFixedLoanJournal(candidateState, recognitionTx, period, request.runContext, original, obligation, { kind: "interest_recognition", occurrenceId }); transactions.push(recognitionTx); interestExpense = interestExpense.plus(currentInterest); }
        if (newlyDuePrincipal.isPositive()) { const recognition = createRecognitionFact({ id: recognitionId(`recognition:${classification(loan).identityPrefix}-principal-due:${loan.id}:${at}`), category: classification(loan).principalDue, amount: newlyDuePrincipal, recognizedAt: at, sourceOccurrenceKey: occurrenceId, provenance: generatedProvenance, traceRefs }, candidateState.identities.recognitionIds); registerAuthoritativeIdentity(candidateState.identities, "recognitionIds", recognition.id); recognitions.push(recognition); const obligation = createObligation({ id: claimId(`obligation:${classification(loan).identityPrefix}-principal:${loan.id}:${at}`), category: classification(loan).principalDue, originatingRecognitionId: recognition.id, economicOwnerId: loan.ownerId, balanceEntityId: loan.principalLiabilityId, originalAmount: newlyDuePrincipal, recognizedAt: at, dueAt: at, traceRefs }, authoritativeClaimHistory(candidateState)); candidateState.obligations[obligation.id] = obligation; effects.push(createSemanticEffect({ id: semanticEffectId(`effect:${recognition.id}`), kind: "recognition", category: classification(loan).principalDue, amount: newlyDuePrincipal, occurredAt: at, sourceOccurrenceKey: occurrenceId, recognitionId: recognition.id, provenance: generatedProvenance, traceRefs }), createSemanticEffect({ id: semanticEffectId(`effect:${obligation.id}`), kind: "claim", category: classification(loan).principalDue, amount: newlyDuePrincipal, occurredAt: at, sourceOccurrenceKey: occurrenceId, recognitionId: recognition.id, claimId: obligation.id, provenance: generatedProvenance, traceRefs })); }
        const interestClaims = claimsFor(candidateState, loan.interestPayableLiabilityId, classification(loan).interestPayable); const principalClaims = claimsFor(candidateState, loan.principalLiabilityId, classification(loan).principalDue); const requiredClaims = [...interestClaims, ...principalClaims]; const requiredAmount = claimTotal(requiredClaims, request.input.baseCurrency); if (!requiredAmount.isPositive()) periodFailure(`Loan ${loan.id} has debt activity without required debt service`, loan.id);
        const requiredProposals = requiredClaims.map((claim) => { const proposal = createSettlementProposal({ id: settlementProposalId(`proposal:${classification(loan).identityPrefix}-required:${claim.id}:${at}`), claimId: claim.id, requestedAmount: claim.outstandingAmount, requestedAt: at, fundingPolicyId: loan.fundingPolicy.id, provenance: generatedProvenance, traceRefs }, claim); proposals.push(proposal); return { claim, proposal }; });
        const debit = fixedLoanFundingBalances(candidateState, balances(candidateState), original,
          requiredDescriptorId(request.runContext, loan, at), requiredAmount);
        const groupFunding = resolveAllOrNothingFunding(fundingConstraintId(`${classification(loan).identityPrefix}-required:${loan.id}:${at}`), requiredProposals, loan.fundingPolicy, debit.balances, at); outcomes.push(groupFunding.outcome); if (groupFunding.liquidityShortfall !== undefined) { shortfalls.push(Object.freeze({ ...groupFunding.liquidityShortfall, origin: "required_debt_service" as const })); diagnostics.push(validationIssue({ severity: "warning", code: debit.debitDenied ? "FIXED_LOAN_DEBIT_PERMISSION_DENIED" : issueCodes.liquidityShortfall, message: debit.debitDenied ? "Required service is unpaid because independent BANK authorization is unavailable." : `Scheduled debt service could not be funded in full for loan ${loan.id}`, entityType: "funding_constraint", entityId: groupFunding.outcome.constraintId, relatedIds: [loan.fundingPolicy.id] })); }
        if (groupFunding.outcome.status === "fully_satisfied") assertFixedLoanBankAllocation(candidateState, original, groupFunding.potentialAllocations);
        let scheduledPrincipalPaid = Money.zero(request.input.baseCurrency);
        if (groupFunding.outcome.status === "fully_satisfied") for (const { claim, proposal } of requiredProposals) { const funding = resolveFunding(proposal, claim, loan.fundingPolicy, balances(candidateState), at); const acceptedFunding = isAcceptedFundingResolution(funding) ? funding : periodFailure("Accepted debt-service group did not produce accepted component funding", loan.id); const accepted = createSettlement({ id: settlementId(`settlement:${claim.id}:${at}`), settledAt: at, provenance: generatedProvenance, traceRefs }, acceptedFunding, claim, candidateState.identities.settlementIds); registerAuthoritativeIdentity(candidateState.identities, "settlementIds", accepted.id); settlements.push(accepted); candidateState.obligations[claim.id] = applySettlement(claim, accepted) as Obligation; const isInterest = claim.balanceEntityId === loan.interestPayableLiabilityId; effects.push(createSemanticEffect({ id: semanticEffectId(`effect:${accepted.id}`), kind: "settlement", category: isInterest ? classification(loan).interestPayable : classification(loan).principalDue, amount: accepted.amount, occurredAt: at, claimId: accepted.claimId, settlementId: accepted.id, provenance: generatedProvenance, traceRefs })); const settlementTx = transaction(`tx:settlement:${classification(loan).identityPrefix}-${isInterest ? "interest" : "principal"}:${claim.id}:${at}`, at, isInterest ? classification(loan).interestSettlement : classification(loan).principalPayment, [{ posting: "debit", type: "liability", amount: accepted.amount, entityId: isInterest ? loan.interestPayableLiabilityId : loan.principalLiabilityId }, ...acceptedFunding.fundingAllocations.map((allocation): AccountingLegDraft => ({ posting: "credit", type: "cash", amount: allocation.amount, accountId: allocation.accountId, cashFlowClass: isInterest ? "operating" : "financing" }))], traceRefs); postFixedLoanJournal(candidateState, settlementTx, period, request.runContext, original, claim, { kind: isInterest ? "interest_settlement" : "principal_settlement", occurrenceId, settlement: accepted }); transactions.push(settlementTx); if (!isInterest) scheduledPrincipalPaid = scheduledPrincipalPaid.plus(accepted.amount); }
        principalReduction = principalReduction.plus(scheduledPrincipalPaid);
        if (summary !== undefined) compactBalances.push(Object.freeze({ loanId: loan.id, scheduledAt: at, openingPrincipal,
          endingPrincipal: candidateState.liabilities[loan.principalLiabilityId]!.balance,
          outstandingInterest: candidateState.liabilities[loan.interestPayableLiabilityId]!.balance, scheduledFundingStatus: groupFunding.outcome.status }));
        else {
          const result: MutableLiabilityResult = { loanId: loan.id, occurrenceId, scheduledAt: at, openingPrincipal, contractualPayment, currentInterest, scheduledPayment: requiredAmount, scheduledPrincipalPaid, extraPrincipalPaid: Money.zero(request.input.baseCurrency), endingPrincipal: candidateState.liabilities[loan.principalLiabilityId]!.balance, outstandingInterest: candidateState.liabilities[loan.interestPayableLiabilityId]!.balance, scheduledFundingStatus: groupFunding.outcome.status, traceRefs }; loanResults.push(result);
          if (groupFunding.outcome.status === "fully_satisfied" && extraInstruction !== undefined && extraPrincipalProposed.isPositive()) pendingExtras.push({ original, loan, instruction: extraInstruction, proposedAmount: extraPrincipalProposed, traceRefs, result });
        }
      }
      pendingExtras.sort((left, right) => right.loan.settlementPriority - left.loan.settlementPriority || left.loan.id.localeCompare(right.loan.id));
      for (const pending of pendingExtras) {
        const { loan, instruction, traceRefs, result } = pending; const principal = candidateState.liabilities[loan.principalLiabilityId]!.balance; const amount = pending.proposedAmount.compare(principal) > 0 ? principal : pending.proposedAmount; if (amount.isZero()) continue;
        const provisionalRight = createRight({ id: claimId(`right:extra-principal:${instruction.id}:${at}`), category: classification(loan).extraOption, originatingRecognitionId: recognitionId(`recognition:extra-principal-option:${instruction.id}:${at}`), economicOwnerId: loan.ownerId, balanceEntityId: loan.principalLiabilityId, originalAmount: amount, recognizedAt: at, dueAt: at, traceRefs }, authoritativeClaimHistory(candidateState)); const provisionalProposal = createSettlementProposal({ id: settlementProposalId(`proposal:${provisionalRight.id}`), claimId: provisionalRight.id, requestedAmount: amount, requestedAt: at, fundingPolicyId: instruction.fundingPolicy.id, provenance: provenance(loan, at, result.occurrenceId), traceRefs }, provisionalRight);
        const debit = fixedLoanFundingBalances(candidateState, balances(candidateState), pending.original,
          extraDescriptorId(request.runContext, loan, instruction, at), amount);
        const prepaymentFunding = resolveAllOrNothingFunding(fundingConstraintId(`${classification(loan).identityPrefix}-extra:${instruction.id}:${at}`), [{ proposal: provisionalProposal, claim: provisionalRight }], instruction.fundingPolicy, debit.balances, at); outcomes.push(prepaymentFunding.outcome); result.extraFundingStatus = prepaymentFunding.outcome.status;
        if (prepaymentFunding.liquidityShortfall !== undefined) { shortfalls.push(Object.freeze({ ...prepaymentFunding.liquidityShortfall, origin: "extra_principal" as const })); diagnostics.push(validationIssue({ severity: "warning", code: debit.debitDenied ? "FIXED_LOAN_DEBIT_PERMISSION_DENIED" : issueCodes.liquidityShortfall, message: debit.debitDenied ? "Independent BANK authorization for optional extra principal is unavailable." : `Voluntary extra principal could not be funded for instruction ${instruction.id}`, entityType: "funding_constraint", entityId: prepaymentFunding.outcome.constraintId, relatedIds: [instruction.fundingPolicy.id] })); continue; }
        const extraOccurrenceId = generatedOccurrenceKey({ scenarioId: request.runContext.scenarioId, primitiveInstanceId: instruction.primitiveInstanceId, scheduledAt: at, semanticEffectType: "extra-principal-payment", economicTargetId: loan.principalLiabilityId }); registerAuthoritativeIdentity(candidateState.identities, "generatedOccurrenceKeys", extraOccurrenceId); const extraProvenance: FactProvenance = createFactProvenance({ factKind: "model_generated", sourceType: "model", sourceId: instruction.primitiveInstanceId, effectiveAt: at, generatedOccurrenceKey: extraOccurrenceId }); const recognition = createRecognitionFact({ id: recognitionId(`recognition:extra-principal-option:${instruction.id}:${at}`), category: classification(loan).extraOption, amount, recognizedAt: at, sourceOccurrenceKey: extraOccurrenceId, provenance: extraProvenance, traceRefs }, candidateState.identities.recognitionIds); registerAuthoritativeIdentity(candidateState.identities, "recognitionIds", recognition.id); recognitions.push(recognition); const right = createRight({ id: claimId(`right:extra-principal:${instruction.id}:${at}`), category: classification(loan).extraOption, originatingRecognitionId: recognition.id, economicOwnerId: loan.ownerId, balanceEntityId: loan.principalLiabilityId, originalAmount: amount, recognizedAt: at, dueAt: at, traceRefs }, authoritativeClaimHistory(candidateState)); candidateState.obligations[right.id] = right; const proposal = createSettlementProposal({ id: settlementProposalId(`proposal:${right.id}`), claimId: right.id, requestedAmount: amount, requestedAt: at, fundingPolicyId: instruction.fundingPolicy.id, provenance: extraProvenance, traceRefs }, right); proposals.push(proposal); effects.push(createSemanticEffect({ id: semanticEffectId(`effect:${recognition.id}`), kind: "recognition", category: classification(loan).extraOption, amount, occurredAt: at, sourceOccurrenceKey: extraOccurrenceId, recognitionId: recognition.id, provenance: extraProvenance, traceRefs }), createSemanticEffect({ id: semanticEffectId(`effect:${right.id}`), kind: "claim", category: classification(loan).extraOption, amount, occurredAt: at, sourceOccurrenceKey: extraOccurrenceId, recognitionId: recognition.id, claimId: right.id, provenance: extraProvenance, traceRefs })); const funding = resolveFunding(proposal, right, instruction.fundingPolicy, balances(candidateState), at); const acceptedFunding = isAcceptedFundingResolution(funding) ? funding : periodFailure("Accepted prepayment constraint did not produce accepted funding", instruction.id); const accepted = createSettlement({ id: settlementId(`settlement:${right.id}`), settledAt: at, provenance: extraProvenance, traceRefs }, acceptedFunding, right, candidateState.identities.settlementIds); registerAuthoritativeIdentity(candidateState.identities, "settlementIds", accepted.id); settlements.push(accepted); candidateState.obligations[right.id] = applySettlement(right, accepted) as Right; effects.push(createSemanticEffect({ id: semanticEffectId(`effect:${accepted.id}`), kind: "settlement", category: classification(loan).extraOption, amount: accepted.amount, occurredAt: at, sourceOccurrenceKey: extraOccurrenceId, claimId: accepted.claimId, settlementId: accepted.id, provenance: extraProvenance, traceRefs })); const extraTx = transaction(`tx:extra-principal:${instruction.id}:${at}`, at, classification(loan).extraPayment, [{ posting: "debit", type: "liability", amount: accepted.amount, entityId: loan.principalLiabilityId }, ...acceptedFunding.fundingAllocations.map((allocation): AccountingLegDraft => ({ posting: "credit", type: "cash", amount: allocation.amount, accountId: allocation.accountId, cashFlowClass: "financing" }))], traceRefs); postFixedLoanJournal(candidateState, extraTx, period, request.runContext, pending.original, right, { kind: "extra_principal", occurrenceId: extraOccurrenceId, settlement: accepted }); transactions.push(extraTx); result.extraPrincipalPaid = accepted.amount; result.endingPrincipal = candidateState.liabilities[loan.principalLiabilityId]!.balance; principalReduction = principalReduction.plus(accepted.amount);
      }
    }
    for (const loan of request.input.loans) { const principal = candidateState.liabilities[loan.principalLiabilityId]!.balance; const principalDue = claimTotal(claimsFor(candidateState, loan.principalLiabilityId, classification(loan).principalDue), request.input.baseCurrency); const interestDue = claimTotal(claimsFor(candidateState, loan.interestPayableLiabilityId, classification(loan).interestPayable), request.input.baseCurrency); if (principalDue.compare(principal) > 0) periodFailure(`Required principal claims exceed authoritative principal for ${loan.id}`, loan.id); if (!interestDue.equals(candidateState.liabilities[loan.interestPayableLiabilityId]!.balance)) periodFailure(`Interest claims do not reconcile with interest payable for ${loan.id}`, loan.id); if (principal.isZero() && principalDue.isPositive()) periodFailure(`Paid-off loan ${loan.id} retains required principal claims`, loan.id); }
    if (summary !== undefined) return Object.freeze({ state: candidateState, primitiveState: candidatePrimitiveState,
      summary: Object.freeze({ interestExpense, balances: Object.freeze(compactBalances), constraintOutcomes: Object.freeze(outcomes),
        liquidityShortfalls: Object.freeze(shortfalls), diagnostics: Object.freeze(diagnostics) }) });
    const result: VerticalSlice4PeriodResult = Object.freeze({ period: Object.freeze({ ...period }), liabilities: Object.freeze(loanResults.map((item) => Object.freeze({ ...item }))), interestExpense, principalReduction, endingPrincipal: totalLiability(candidateState, request.input.loans, "principal", request.input.baseCurrency), outstandingInterest: totalLiability(candidateState, request.input.loans, "interest", request.input.baseCurrency), transactions: Object.freeze(transactions), recognitions: Object.freeze(recognitions), settlementProposals: Object.freeze(proposals), settlements: Object.freeze(settlements), effects: Object.freeze(effects), constraintOutcomes: Object.freeze(outcomes), liquidityShortfalls: Object.freeze(shortfalls), statements: deriveStatements(candidateState, transactions, request.input.baseCurrency), diagnostics: Object.freeze(diagnostics), traceRefs: mergeTraceRefs(periodRefs)! });
    return Object.freeze({ state: candidateState, primitiveState: candidatePrimitiveState, period: result });
}

const runVerticalSlice4Internal = (request: VerticalSlice4RunInput): VerticalSlice4RunResult => {
  const months = request.months ?? utcMonthDifference(request.runContext.simulationStart, request.runContext.simulationEnd); const periods = utcMonthlyPeriods(request.runContext.simulationStart, months); const initialPrimitiveState = createPrimitiveRuntimeStateStore(request.primitiveState); validate({ ...request, primitiveState: initialPrimitiveState }, periods);
  const requestedHorizon = Object.freeze({ start: periods[0]!.start, end: periods[periods.length - 1]!.end }); const runMetadata = createRunMetadata(request.runContext, createInputFingerprint({ runContext: request.runContext, openingState: request.openingState, primitiveState: initialPrimitiveState, model: canonicalInput(request.input), executionPlan: { months } }));
  let state = cloneAuthoritativeState(request.openingState); let primitiveState = initialPrimitiveState; const committed: VerticalSlice4PeriodResult[] = []; const runDiagnostics: ValidationIssue[] = [];
  for (const period of periods) try {
    const prepared = prepareVerticalSlice4Period(request.runContext, request.input, period, state, primitiveState);
    const candidate = request.input.loans.some(loan => loan.originalSource?.version === "fixed-loan-original-reference/v2")
      ? executePreparedVerticalSlice4PeriodCandidate(prepared, state, primitiveState, request.input, request.runContext)
      : executeLoanPeriodCandidate(request, period, state, primitiveState, prepared);
    state = candidate.state; primitiveState = candidate.primitiveState;
    committed.push(candidate.period); runDiagnostics.push(...candidate.period.diagnostics);
  } catch (error) { if (!(error instanceof ValidationError)) throw error; runDiagnostics.push(...error.issues);
    observeAuthoritativeSourceHistory(state, request.runContext);
    return Object.freeze({ status: "incomplete", runMetadata, requestedHorizon, stoppedAt: period.start, ...(committed.length === 0 ? {} : { reachedThrough: committed[committed.length - 1]!.period.end }), state, primitiveState, periods: Object.freeze(committed), diagnostics: Object.freeze(runDiagnostics) }); }
  observeAuthoritativeSourceHistory(state, request.runContext);
  return Object.freeze({ status: "completed", runMetadata, requestedHorizon, reachedThrough: requestedHorizon.end, state, primitiveState, periods: Object.freeze(committed), diagnostics: Object.freeze(runDiagnostics) });
};

export const runVerticalSlice4 = (request: VerticalSlice4RunInput): VerticalSlice4RunResult =>
  request.input.loans.some(loan => loan.originalSource?.version === "fixed-loan-original-reference/v2")
    ? observeStandaloneFixedLoanRun(() => runVerticalSlice4Internal(request)) : runVerticalSlice4Internal(request);

/** Executes VS4 mechanics for one household candidate period. */
export const executeVerticalSlice4PeriodCandidate = (
  request: VerticalSlice4RunInput,
  period: Period,
  openingState: AuthoritativeState,
  primitiveState: PrimitiveRuntimeStateStore,
): { readonly state: AuthoritativeState; readonly primitiveState: PrimitiveRuntimeStateStore; readonly period: VerticalSlice4PeriodResult } => {
  if (request.input.loans.length === 0) {
    const state = cloneAuthoritativeState(openingState); const zero = Money.zero(request.input.baseCurrency); const transactions = Object.freeze([]) as readonly AccountingTransaction[];
    return Object.freeze({ state, primitiveState: createPrimitiveRuntimeStateStore(primitiveState), period: Object.freeze({ period: Object.freeze({ ...period }), liabilities: Object.freeze([]), interestExpense: zero, principalReduction: zero, endingPrincipal: zero, outstandingInterest: zero, transactions, recognitions: Object.freeze([]), settlementProposals: Object.freeze([]), settlements: Object.freeze([]), effects: Object.freeze([]), constraintOutcomes: Object.freeze([]), liquidityShortfalls: Object.freeze([]), statements: deriveStatements(state, transactions, request.input.baseCurrency), diagnostics: Object.freeze([]), traceRefs: Object.freeze([]) }) });
  }
  const scopedContext = Object.freeze({ ...request.runContext, simulationStart: period.start, simulationEnd: period.end });
  const prepared = prepareVerticalSlice4Period(scopedContext, request.input, period, openingState, primitiveState);
  return executePreparedVerticalSlice4Period(prepared, openingState, primitiveState, request.input, scopedContext);
};
export const createVerticalSlice4Id = <Kind extends string>(kind: Kind, value: string): DomainId<Kind> => domainId(kind, value);
