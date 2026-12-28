import {
  assertBalanced,
  accountingTransactionId, createAccountingLeg, createAccountingTransaction,
  type AccountingTransaction,
  type AccountingLegDraft,
  type AccountingTransactionId,
  type AccountId,
  type LiabilityId,
  type PositionId,
} from "../accounting/index.js";
import { failValidation, issueCodes } from "../diagnostics/index.js";
import { createFundingPolicy, fundingPolicyId, isAcceptedFundingResolution, resolveFunding, type FundingPolicy } from "../funding/index.js";
import { domainId, generatedOccurrenceKey, idempotencyKey, type DomainId, type GeneratedOccurrenceKey, type IdempotencyKey } from "../identity/index.js";
import { assertClaimInvariant, normalizeExecutionClaim, materializeClaimLifecycle, settlementIdentityAppendsSince, type SettlementHistoryMeter, type ObligationOrRight } from "../semantics/claim.js";
import { prepareSsaMedicareDeductionProposals, prepareSourcedSsaWithoutMedicare,
  type SsaPayableEvidence, type SsaDeductionRequest } from "../semantics/settlement.js";
import { applySettlement, createObligation, createRight, createSemanticEffect, createSettlement, createSettlementProposal,
  semanticEffectId, settlementProposalId, type Obligation } from "../semantics/index.js";
import { claimId, recognitionId, settlementId, type ClaimId, type RecognitionId, type SettlementId } from "../semantics/identity.js";
import type { CalculationTraceId, CalculationTraceRef } from "../lineage/index.js";
import { createFactProvenance, type ModelGeneratedFactProvenance } from "../model/provenance.js";
import { createRecognitionFact as createRecognitionFactWithHistory, type RecognitionFactDraft, type RecognitionFact } from "../semantics/recognition.js";
import { Currency, DecimalAmount, Money, Quantity, Unit, USD, decimal, money, type Rate } from "../values/index.js";
import { civilDate, instant, type Instant, type Period } from "../time/index.js";
import { sha256 } from "../rules/tax/t1b/contentIdentity.js";
import type { MedicareRouteMonthDescriptor } from "../simulation/d2/integration/medicareRoutes/monthDescriptor.js";
import type { MedicareRouteRunScopeReference, MedicareRouteRunSelection } from "../simulation/d2/integration/medicareRoutes/runScope.js";
import type { RunContext } from "../simulation/run.js";
import type { FsaEventContext, FsaEventReference, FsaRestrictedBalance, FsaRestrictedEffect, FsaRestrictedProof,
  QualifyFsaEvent, QualifiedFsaEvent } from "../simulation/d2/integration/healthShared/contracts.js";
import type { FixedIncomeSelection, FixedIncomeRunScope, FixedIncomeQualification, QualifiedFixedIncomeEvent } from "../simulation/d2/fixedIncome/settlementQualification.js";
import type { HistoricalOperation } from "../simulation/d2/retirement/plans/originalBinding/types.js";

/** Source-owner lookup addresses; neither these values nor their fingerprint
 * authenticate the external source. Domain owners must independently qualify. */
interface D2SourceBinding {
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly ruleVersion: string;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
  readonly householdId: DomainId<"household">;
  readonly personId: DomainId<"person">;
  readonly sourceApprovalId: string;
  readonly paymentApprovalId: string;
  /** Source-authenticated order for operations sharing an economic instant and
   * resource. Balance observations and callback/array order are not witnesses. */
  readonly executionOrder?: { readonly sequenceId: string; readonly position: number };
}
export interface D2FsaSourceBinding extends D2SourceBinding {
  readonly kind: "fsa_paid_reimbursement";
  readonly planId: string;
  readonly planYearId: string;
  readonly memberId: string;
  readonly payeeId: string;
  readonly medicalReceiptId: string;
  readonly expensePaymentId: string;
  readonly incurredAt: Instant;
  readonly entitlementConsumptionId: string;
}
export interface D2CardSourceBinding extends D2SourceBinding {
  readonly kind: "card_interest_payment";
  readonly issuerId: string;
  readonly statementId: string;
  readonly chargeId: string;
  readonly quoteId: string;
  readonly minimum: Money;
}
interface D2ReceiptBase {
  readonly schemaVersion: "d2-shared/settlement-receipt/v1" | "d2-shared/settlement-receipt/v2" | "d2-shared/settlement-receipt/v3";
  readonly nativeHousehold?: {
    readonly original: NativeHouseholdPostingAttachment;
    readonly settlement: NativeHouseholdPostingAttachment;
  };
  readonly id: string;
  readonly operationId: string;
  readonly authorizationId: string;
  readonly claimId: ClaimId;
  readonly paymentId: string;
  readonly recognitionId: RecognitionId;
  readonly settlementId: SettlementId;
  readonly effectiveAt: Instant;
  readonly bankAccountId: AccountId;
  readonly bankCashBefore: Money;
  readonly amount: Money;
  readonly traceIds: readonly CalculationTraceId[];
  /** Canonical evidence content, never a cryptographic authentication claim. */
  readonly sourceEvidenceFingerprint: string;
  /** Original immutable itemized magnitudes AND posting signs. */
  readonly originalTransaction: AccountingTransaction;
  readonly paymentTransaction: AccountingTransaction;
}
export interface D2FsaSettlementReceipt extends D2ReceiptBase {
  readonly kind: "fsa_paid_reimbursement";
  readonly restrictedEvent?: FsaEventReference;
  readonly restrictedContext?: FsaEventContext;
  readonly restrictedRequestDigest?: string;
  readonly source: D2FsaSourceBinding;
  readonly eligibleExpense: Money;
  readonly entitlementConsumed: Money;
}
export interface D2CardSettlementReceipt extends D2ReceiptBase {
  readonly kind: "card_interest_payment";
  readonly source: D2CardSourceBinding;
  readonly liabilityId: LiabilityId;
  readonly liabilityBefore: Money;
  readonly postedInterest: Money;
  readonly postedFee: Money;
  readonly interestAllocation: Money;
  readonly principalAllocation: Money;
  readonly feeAllocation: Money;
}
/** Compact source-owner lookup addresses; original documents and complete
 * principal history stay in their canonical source archive. */
export interface D2HelocSourceBinding extends D2SourceBinding {
  readonly kind: "heloc_phase_service";
  readonly version: "heloc-phase-source/v1";
  readonly issuerId: string;
  readonly lineId: string;
  readonly liabilityId: LiabilityId;
  readonly checkpointId: string;
  readonly historyVersion: string;
  readonly documentId: string;
  readonly documentVersion: string;
  /** Bounded commitment to exact original inputs/history, regenerated by the
   * source owner. It detects changes and never authenticates the publisher. */
  readonly originalInputDigest: string;
  readonly method: "b1_daily_simple" | "issuer_quoted";
  readonly phase: "amortizing" | "balloon";
  readonly phaseStart: Instant;
  readonly phaseEnd: Instant;
  readonly periodStart: Instant;
  readonly periodEnd: Instant;
  readonly dueAt: Instant;
  readonly interestClaimId: string;
  readonly fundingId: string;
  readonly bankDebitId: string;
}
export interface D2HelocSettlementReceipt extends Omit<D2ReceiptBase, "schemaVersion"> {
  readonly schemaVersion: "d2-shared/heloc-settlement/v1";
  readonly kind: "heloc_phase_service";
  readonly source: D2HelocSourceBinding;
  readonly liabilityId: LiabilityId;
  readonly openingPrincipal: Money;
  readonly principalPaid: Money;
  readonly interest: Money;
  readonly fee: Money;
  readonly feeNature: "none" | "documented_service_expense";
  readonly chargeLiabilityId: LiabilityId | null;
  /** Principal-only service references its one actual journal in both slots;
   * no zero expense or second posting is created. */
  readonly originalProof: "recognized_charge" | "principal_only";
}
export type D2SettlementReceipt = D2FsaSettlementReceipt | D2CardSettlementReceipt | D2HelocSettlementReceipt;
/** Requested only at first canonical posting. Original evidence registration
 * does not require a future payment approval or assert reimbursement eligibility. */
interface D2PostingRegistrationBase {
  readonly nativeHousehold?: NativeHouseholdPostingAttachment;
  readonly role: "original" | "settlement";
  readonly operationId: string;
  readonly householdId: DomainId<"household">;
  readonly personId: DomainId<"person">;
  readonly bankAccountId: AccountId;
}
export type D2PostingRegistration = D2PostingRegistrationBase & (
  { readonly kind: "fsa_paid_reimbursement"; readonly planId: string; readonly planYearId: string;
    readonly memberId: string; readonly payeeId: string; readonly medicalReceiptId: string; readonly expensePaymentId: string }
  | { readonly kind: "card_interest_payment"; readonly issuerId: string; readonly statementId: string;
    readonly chargeId: string; readonly liabilityId: LiabilityId }
  | { readonly kind: "retirement_cash_distribution"; readonly distribution: RetirementDistributionRecord }
  | { readonly kind: "education_529_cash"; readonly education: EducationCashPosting }
  | { readonly kind: "education_529_roth"; readonly education: EducationRothPosting }
  | { readonly kind: "workplace_cash_original"; readonly workplace: WorkplaceCashPosting }
  | { readonly kind: "ira_conversion_original"; readonly conversion: IraConversionPosting }
  | { readonly kind: "heloc_phase_service"; readonly service: D2HelocSettlementReceipt }
  | { readonly kind: "household_domain"; readonly evidence: HouseholdDomainPostingEvidence }
  | { readonly kind: "ssa_medicare_payment"; readonly paymentKey: string }
  | { readonly kind: "fixed_loan_original"; readonly evidence: FixedLoanPostingEvidence }
  | { readonly kind: "consumer_debt_original"; readonly evidence: ConsumerDebtPostingEvidence;
      readonly helocPrincipalOrdinal?: number; readonly helocJournalOrdinal?: number }
  | { readonly kind: "payroll_health_deduction"; readonly deduction: PayrollHealthDeductionEvidence });

/** Opt-in source/state seam. Composition registers publishers; generic state
 * never imports an integration, invents a cutoff, or authenticates tags. */
export interface HouseholdBankEventContext extends D2SettlementSourceContext {
  readonly runId: string;
  readonly eventId: string;
  readonly eventAt: Instant;
  readonly householdId: DomainId<"household">;
  readonly personId: DomainId<"person">;
  readonly bankAccountId: AccountId;
  readonly direction: "credit" | "debit";
  readonly pensionRun?: { readonly scenarioId: string; readonly start: Instant; readonly end: Instant };
  readonly fixedIncomeRun?: { readonly scenarioId: string; readonly start: Instant; readonly end: Instant };
}
export interface HouseholdBankRoutePin {
  readonly version: "household-bank-route/v1";
  readonly accountKind: "checking" | "savings";
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly digest: string;
  /** Person-owned routes are admitted only by the applicable original-backed writer. */
  readonly personOwnerId?: DomainId<"person">;
}

export interface FixedLoanPostingEvidence {
  readonly version: "fixed-loan-posting/v1" | "fixed-loan-posting/v2";
  readonly context: HouseholdBankEventContext & { readonly scenarioId: string; readonly direction: "debit" };
  readonly period: { readonly start: Instant; readonly end: Instant };
  readonly loanId: string;
  readonly occurrenceId: GeneratedOccurrenceKey;
  readonly family: "mortgage" | "auto" | "student";
  readonly legalOwnerId: DomainId<"household"> | DomainId<"person">;
  readonly liabilityId: LiabilityId;
  readonly claimId: ClaimId;
  readonly recognitionId: RecognitionId;
  readonly amount: Money;
  readonly authorizedTotal: Money;
  readonly original: import("../simulation/d2/integration/b1Shared/references.js").BoundFixedLoanSource | {
    readonly version: "fixed-loan-original-reference/v1";
    readonly publisherId: string;
    readonly lenderId: string;
    readonly lenderAccountId: string;
    readonly contractSourceId: string;
  };
  readonly contractRevisionId: string;
  readonly paymentSourceId: string;
  readonly paymentRevisionId: string;
  readonly inventoryDigest: string;
  readonly classification:
    | { readonly kind: "interest_recognition" }
    | { readonly kind: "interest_settlement" | "principal_settlement" | "extra_principal";
        readonly settlementId: SettlementId; readonly route: HouseholdBankRoutePin; readonly bankInventoryDigest: string;
        readonly bankAuthorizationId?: string };
}

let fixedLoanPostingAuthority: ((evidence: FixedLoanPostingEvidence, transaction: AccountingTransaction) => boolean) | undefined;

export function registerFixedLoanPostingAuthority(authority: NonNullable<typeof fixedLoanPostingAuthority>): void {
  if (fixedLoanPostingAuthority !== undefined) throw new Error("FIXED_LOAN_POSTING_AUTHORITY_DUPLICATE");
  fixedLoanPostingAuthority = authority;
}

export interface ConsumerDebtPostingEvidence {
  readonly version: "b1-debt-posting/v1" | "b1-debt-posting/v2" | "b1-debt-posting/v3";
  readonly query: import("../simulation/d2/integration/b1Shared/references.js").ConsumerDebtOriginalQuery;
  readonly issuerDigest: string;
  readonly obligationDigest?: string;
  readonly issuerAuthorizationId?: string;
  readonly eventId: string;
  readonly liabilityId: LiabilityId;
  readonly balanceBefore: Money;
  readonly chargeLiabilityId?: LiabilityId;
  readonly role: "original" | "settlement";
  readonly bank?: { readonly digest: string; readonly authorizationId: string; readonly ownerId: string; readonly accountKind: "checking" | "savings" };
  readonly priorTransactionId?: AccountingTransactionId;
  readonly cardRecognition?: { readonly kind: "purchase" | "refund" | "interest" | "ordinary_fee"; readonly id: RecognitionId };
  readonly principalSettlementId?: SettlementId;
  readonly cardChargeSettlements?: readonly { readonly claimId: ClaimId; readonly recognitionId: RecognitionId;
    readonly settlementId: SettlementId; readonly settledAmount: Money }[];
  readonly cardPaymentAllocation?: import("../simulation/d2/debt/revolving/index.js").PaymentSplit;
  readonly helocServiceAllocation?: { readonly interest: Money; readonly fee: Money };
  readonly helocPrincipalPrefix?: { readonly count: number; readonly commitment: string };
  readonly helocFundingId?: string;
  readonly helocServiceClaimId?: string;
  readonly claim?: { readonly claimId: ClaimId; readonly recognitionId: RecognitionId; readonly settlementId?: SettlementId;
    readonly settledAmount?: Money };
}

interface HelocPostingOriginalIdentities {
  readonly fundingId?: string | undefined;
  readonly serviceClaimId?: string | undefined;
}
type ConsumerDebtPostingAuthority = (evidence: ConsumerDebtPostingEvidence, tx: AccountingTransaction,
  opening?: AuthoritativeState, principalHistory?: HelocPrincipalHistoryView) => boolean | HelocPostingOriginalIdentities;
const consumerDebtAuthorities = new Map<string, ConsumerDebtPostingAuthority>();
export function registerConsumerDebtPostingAuthority(family: "heloc" | "credit_card",
  authority: ConsumerDebtPostingAuthority): void {
  if (consumerDebtAuthorities.has(family)) throw new Error("B1_DEBT_POSTING_AUTHORITY_DUPLICATE");
  consumerDebtAuthorities.set(family, authority);
}

const approvedConsumerDebtRegistrations = new WeakSet<D2PostingRegistration>();

export function consumerHelocChargeLiabilityId(liabilityId: string): LiabilityId {
  const digest = sha256(`b1:heloc-charge:${liabilityId}`);
  return domainId("liability", `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`);
}

function qualifyConsumerDebtPosting(tx: AccountingTransaction, e: ConsumerDebtPostingEvidence,
  opening?: AuthoritativeState, principalHistory?: HelocPrincipalHistoryView): HelocPostingOriginalIdentities | undefined {
  const qualified = consumerDebtAuthorities.get(e.query.binding.family)?.(e, tx, opening, principalHistory);
  if (!qualified)
    d2Invalid("Consumer debt original or BANK authorization unavailable or changed");
  return typeof qualified === "object" ? qualified : undefined;
}

function validateConsumerDebtPosting(state: AuthoritativeState, tx: AccountingTransaction,
  r: Extract<D2PostingRegistration, { kind: "consumer_debt_original" }>): HelocPostingOriginalIdentities | undefined {
  const e = r.evidence, { binding, run, eventAt } = e.query;
  const orderedPrincipal = e.version === "b1-debt-posting/v3" && binding.family === "heloc" && e.query.issuerPurpose === undefined;
  const compact = e.version === "b1-debt-posting/v3" && !orderedPrincipal;
  const prefix = e.helocPrincipalPrefix;
  const separateHeloc = (e.version === "b1-debt-posting/v2" || compact) && binding.family === "heloc" &&
    (e.role === "original" ? e.query.issuerPurpose === "heloc_service" && e.obligationDigest === undefined
      : e.query.issuerPurpose === "heloc_payment" && /^sha256:[a-f0-9]{64}$/.test(e.obligationDigest ?? ""));
  if (!(separateHeloc || (orderedPrincipal || e.version === "b1-debt-posting/v1") && e.obligationDigest === undefined && e.query.issuerPurpose !== "heloc_payment") ||
      (compact ? prefix === undefined || !Number.isSafeInteger(prefix.count) || prefix.count < 0 ||
        !/^sha256:[a-f0-9]{64}$/.test(prefix.commitment) : prefix !== undefined) ||
      (r.helocPrincipalOrdinal !== undefined && (!helocPrincipalLeg(tx, e) ||
        e.version !== "b1-debt-posting/v3" || !Number.isSafeInteger(r.helocPrincipalOrdinal) || r.helocPrincipalOrdinal < 1)) ||
      (e.version === "b1-debt-posting/v3" && helocPrincipalLeg(tx, e) !== undefined && r.helocPrincipalOrdinal === undefined) ||
      (e.version === "b1-debt-posting/v3" ? !Number.isSafeInteger(r.helocJournalOrdinal) || (r.helocJournalOrdinal ?? 0) < 1 :
        r.helocJournalOrdinal !== undefined || e.helocFundingId !== undefined || e.helocServiceClaimId !== undefined) ||
      e.query.version !== "b1-debt-original-query/v1" || r.nativeHousehold !== undefined ||
      r.role !== e.role || r.operationId !== e.eventId || r.householdId !== binding.householdId ||
      r.personId !== binding.personId || r.bankAccountId !== binding.bankAccountId || eventAt !== tx.date ||
      run.scenarioId !== binding.scenarioId || eventAt < run.simulationStart || eventAt >= run.simulationEnd ||
      run.dataCutoff > run.asOf || !/^sha256:[a-f0-9]{64}$/.test(e.issuerDigest) ||
      !state.liabilities[e.liabilityId]?.balance.currency.equals(USD) || state.liabilities[e.liabilityId]!.balance.isNegative() ||
      tx.legs.some(leg => !leg.amount.currency.equals(USD) || !leg.amount.isPositive() || !leg.amount.amount.fitsScale(USD.minorUnitScale)))
    d2Invalid("Consumer debt posting does not match canonical run, parties or amounts");
  assertBalanced(tx);
  const cash = tx.legs.filter(leg => leg.type === "cash");
  const liability = state.liabilities[e.liabilityId]!;
  const obligations = tx.legs.filter(leg => leg.type === "liability");
  if (e.liabilityId !== binding.liabilityId || liability.id !== binding.liabilityId || obligations.length === 0 ||
      new Set(obligations.map(leg => leg.entityId)).size !== obligations.length ||
      obligations.some(leg => leg.entityId !== e.liabilityId && leg.entityId !== e.chargeLiabilityId) ||
      (e.chargeLiabilityId !== undefined && (binding.family !== "heloc" ||
        e.chargeLiabilityId !== consumerHelocChargeLiabilityId(binding.liabilityId) || !state.liabilities[e.chargeLiabilityId])))
    d2Invalid("Consumer debt journal must address its canonical liability");
  if (e.bank) {
    const bank = state.accounts[r.bankAccountId];
    if (cash.length !== 1 || cash[0]!.accountId !== r.bankAccountId || bank?.id !== r.bankAccountId ||
        bank.kind !== e.bank.accountKind || bank.ownerId !== e.bank.ownerId ||
        (bank.ownerId !== r.householdId && bank.ownerId !== r.personId) || bank.cash.isNegative() ||
        e.query.bankEvent?.eventId !== e.eventId ||
        e.query.bankEvent?.direction !== (cash[0]!.posting === "debit" ? "credit" : "debit"))
      d2Invalid("Consumer debt journal does not match the independently authorized BANK");
  } else if (cash.length > 0 || r.role === "settlement" || e.query.bankEvent !== undefined)
    d2Invalid("Consumer debt cash movement requires BANK authorization");
  if (e.priorTransactionId) {
    const prior = state.d2PostedTransactions?.[e.priorTransactionId];
    if (!prior || prior.registration.kind !== r.kind || prior.registration.evidence.query.binding.liabilityId !== binding.liabilityId ||
        prior.transaction.date > tx.date || prior.transaction.id === tx.id)
      d2Invalid("Consumer debt posting lacks its prior canonical proof");
  }
  if (e.cardRecognition !== undefined && (binding.family !== "credit_card" || r.role !== "original" || e.bank !== undefined ||
      String(e.cardRecognition.id) !== tx.id || !state.identities.recognitionIds.includes(e.cardRecognition.id) ||
      (e.cardRecognition.kind === "refund" && e.priorTransactionId === undefined)))
    d2Invalid("Card recognition must bind exactly one original expense occurrence");
  if (e.principalSettlementId !== undefined && (e.claim !== undefined || r.role !== "settlement" ||
      e.cardChargeSettlements !== undefined || !state.identities.settlementIds.includes(e.principalSettlementId)))
    d2Invalid("Principal-only debit lacks its canonical settlement identity");
  if (e.cardChargeSettlements !== undefined) {
    if (binding.family !== "credit_card" || r.role !== "settlement" || e.claim !== undefined || e.cardChargeSettlements.length === 0 ||
        new Set(e.cardChargeSettlements.map(entry => entry.claimId)).size !== e.cardChargeSettlements.length)
      d2Invalid("Card charge allocation requires distinct recognized claims and an actual debit");
    for (const entry of e.cardChargeSettlements) {
      const claim = state.obligations[entry.claimId];
      if (!claim || claim.originatingRecognitionId !== entry.recognitionId || claim.economicOwnerId !== binding.legalOwnerId ||
          claim.balanceEntityId !== e.liabilityId || !claim.settlementIds.includes(entry.settlementId) ||
          !state.identities.settlementIds.includes(entry.settlementId)) d2Invalid("Card allocation lacks its settled original charge");
    }
  }
  if (e.claim) {
    const claim = state.obligations[e.claim.claimId] ?? d2Invalid("Consumer debt posting lacks its canonical claim");
    if (claim.originatingRecognitionId !== e.claim.recognitionId || claim.economicOwnerId !== binding.legalOwnerId ||
        claim.balanceEntityId !== (e.chargeLiabilityId ?? e.liabilityId) || !state.identities.recognitionIds.includes(e.claim.recognitionId) ||
        (e.claim.settlementId !== undefined && (!claim.settlementIds.includes(e.claim.settlementId) ||
          !state.identities.settlementIds.includes(e.claim.settlementId))))
      d2Invalid("Consumer debt posting lacks its canonical claim lifecycle");
    if (r.role === "original" && (!claim.originalAmount.equals(tx.legs[0]!.amount) || claim.recognizedAt !== tx.date))
      d2Invalid("Debt claim does not match the amount and instant of its recognized charge");
  }
  return qualifyConsumerDebtPosting(tx, e);
}

export function applyConsumerDebtPosting(state: AuthoritativeState, tx: AccountingTransaction, evidence: ConsumerDebtPostingEvidence): void {
  const { binding } = evidence.query;
  const principal = evidence.version === "b1-debt-posting/v3" ? helocPrincipalLeg(tx, evidence) : undefined;
  if (evidence.version === "b1-debt-posting/v3" && !d2PostingHistories.has(state)) validateD2PostingHistory(state);
  const registration: D2PostingRegistration = { kind: "consumer_debt_original", evidence, role: evidence.role,
    operationId: evidence.eventId, householdId: domainId("household", binding.householdId),
    personId: domainId("person", binding.personId), bankAccountId: domainId("account", binding.bankAccountId),
    ...(evidence.version !== "b1-debt-posting/v3" ? {} : {
      helocJournalOrdinal: (d2PostingHistories.get(state)?.helocJournalFrontiers.get(evidence.liabilityId)?.ordinal ?? 0) + 1,
    }),
    ...(principal === undefined ? {} : { helocPrincipalOrdinal: postedHelocPrincipalCount(state, evidence.liabilityId) + 1 }) };
  qualifyConsumerDebtPosting(tx, evidence, state);
  if (!state.liabilities[evidence.liabilityId]?.balance.equals(evidence.balanceBefore))
    d2Invalid("Consumer debt original differs from the actual pre-posting balance");
  for (const leg of tx.legs) {
    if (leg.type === "cash" && leg.posting === "credit" && state.accounts[leg.accountId]!.cash.compare(leg.amount) < 0)
      d2Invalid("Consumer debt settlement exceeds available BANK cash");
    if (leg.type === "liability" && leg.posting === "debit" && state.liabilities[leg.entityId]!.balance.compare(leg.amount) < 0)
      d2Invalid("Consumer debt posting exceeds the liability balance");
  }
  approvedConsumerDebtRegistrations.add(registration);
  applyAccountingTransactionAtomically(state, tx, registration);
}
export type HouseholdEconomicFamily = "wage" | "payroll_health" | "ssa" | "pension" | "retirement"
  | "fsa" | "card" | "heloc" | "medicare" | "health_premium" | "education" | "fixed_income";
export interface HouseholdEconomicOriginalReference {
  readonly version: "household-economic-original/v1";
  readonly family: HouseholdEconomicFamily;
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly digest: string;
}
export type HouseholdEconomicParty = { readonly kind: "person"; readonly id: DomainId<"person"> }
  | { readonly kind: "household"; readonly id: DomainId<"household"> }
  | { readonly kind: "organization"; readonly id: string }
  | { readonly kind: "account"; readonly id: AccountId };
export interface HouseholdEconomicWitness {
  readonly original: HouseholdEconomicOriginalReference;
  readonly source: HouseholdEconomicParty;
  readonly payer: HouseholdEconomicParty;
  readonly beneficiary: DomainId<"person">;
}
interface HouseholdDomainPostingContext {
  readonly context: HouseholdBankEventContext;
  readonly route: HouseholdBankRoutePin;
  /** One combined proof/journal, including wage + payroll-health where needed.
   * Each publisher independently confirms the complete family set. */
  readonly originals: readonly HouseholdEconomicWitness[];
  readonly pension?: PensionPostingIdentity;
}
export interface PensionPostingIdentity {
  readonly claimId: string;
  readonly paymentId: string;
  readonly receiptId: string;
  readonly basisRecovered?: Money;
  readonly basisLaw?: { readonly method: "simplified_method"; readonly ruleSnapshotId: string; readonly ruleVersion: string };
  readonly withholding: readonly { readonly jurisdiction: string; readonly taxYear: string; readonly amount: Money }[];
}
export type HouseholdDomainPostingEvidence = HouseholdDomainPostingContext & (
  | { readonly version: "household-domain-posting/v1"; readonly paidExpenseBinding?: never }
  | { readonly version: "household-domain-posting/v2"; readonly paidExpenseBinding: string }
  | { readonly version: "household-domain-posting/v3"; readonly paidExpenseBinding?: never; readonly fsa: FsaEventReference }
  | { readonly version: "household-domain-posting/v4"; readonly paidExpenseBinding?: never; readonly recognitionBinding: string;
      readonly occurrenceId: GeneratedOccurrenceKey }
);
export interface HouseholdPaidExpenseOriginal {
  readonly expenseId: string;
  readonly occurrenceId: string;
  readonly claimId: string;
  readonly period: Period;
  readonly recognition: AccountingTransaction;
  readonly settlement: AccountingTransaction;
}
/** A native journal attachment authenticates source identity, never a second
 * ledger. NONBANK is reserved for an issuer card original without cash. */
export interface NativeHouseholdPostingAttachment {
  readonly version: "native-household-posting/v1";
  readonly transactionId: AccountingTransactionId;
  readonly family: "ssa" | "retirement" | "fsa" | "card";
  readonly cashRole: "bank" | "nonbank";
  readonly context: HouseholdBankEventContext;
  readonly route?: HouseholdBankRoutePin;
  readonly originals: readonly HouseholdEconomicWitness[];
}
export interface HouseholdBankRouteAuthority {
  readonly qualify: (pin: HouseholdBankRoutePin, context: HouseholdBankEventContext, family?: "health_premium") => boolean;
}
export interface HouseholdEconomicOriginalAuthority {
  readonly requiresPaidExpenseBinding?: true;
  /** Reconstruct from independently owned originals, including amendments and
   * withdrawals. Existing family ports may be explicitly rebound by owners. */
  readonly qualify: (reference: HouseholdEconomicOriginalReference, context: HouseholdBankEventContext,
    composition?: "fsa_payroll") => {
    readonly witness: HouseholdEconomicWitness;
    readonly transaction: AccountingTransaction;
    readonly context: HouseholdBankEventContext;
    readonly requiredFamilies: readonly HouseholdEconomicFamily[];
    readonly paidExpense?: HouseholdPaidExpenseOriginal;
    readonly payrollHealth?: HouseholdPayrollHealthEvidence;
    readonly bankOwnerId?: string;
    readonly payrollHealthCommitCutoff?: D2SettlementSourceContext;
    readonly payrollHealthPublisher?: Pick<HouseholdEconomicOriginalReference, "publisherId" | "sourceId">;
    readonly fsa?: FsaEventReference;
    /** Native FSA/issuer originals also authenticate their compact legal source
     * identity before a later settlement receipt exists. Generic S1 ignores it. */
    readonly nativeSource?: NativeHouseholdOriginalSource;
    readonly pension?: PensionPostingIdentity;
  } | undefined;
}
export type NativeHouseholdOriginalSource =
  Pick<Extract<D2PostingRegistration, { readonly kind: "fsa_paid_reimbursement" }>,
    "kind" | "planId" | "planYearId" | "memberId" | "payeeId" | "medicalReceiptId" | "expensePaymentId">
  | Pick<Extract<D2PostingRegistration, { readonly kind: "card_interest_payment" }>,
    "kind" | "issuerId" | "statementId" | "chargeId" | "liabilityId">;
let householdBankRouteAuthority: HouseholdBankRouteAuthority | undefined;
const householdEconomicAuthorities = new Map<string, HouseholdEconomicOriginalAuthority>();
export const registerHouseholdBankRouteAuthority = (authority: HouseholdBankRouteAuthority): void => {
  if (householdBankRouteAuthority) throw new Error("HOUSEHOLD_BANK_AUTHORITY_DUPLICATE");
  householdBankRouteAuthority = Object.freeze({ qualify: authority.qualify.bind(authority) });
};
export const registerHouseholdEconomicOriginalAuthority = (family: HouseholdEconomicFamily, publisherId: string,
  authority: HouseholdEconomicOriginalAuthority): void => {
  const key = JSON.stringify([family, publisherId]);
  if (!publisherId.trim() || householdEconomicAuthorities.has(key)) throw new Error("HOUSEHOLD_ECONOMIC_AUTHORITY_DUPLICATE");
  const requiresPaidExpenseBinding = authority.requiresPaidExpenseBinding;
  if (requiresPaidExpenseBinding !== undefined && requiresPaidExpenseBinding !== true)
    throw new Error("HOUSEHOLD_ECONOMIC_AUTHORITY_INVALID_PROOF_FLOOR");
  householdEconomicAuthorities.set(key, Object.freeze({ qualify: authority.qualify.bind(authority),
    ...(requiresPaidExpenseBinding === true ? { requiresPaidExpenseBinding } : {}) }));
};

export interface PayrollHealthSourceBinding {
  readonly version: "payroll-health-source/v1";
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly householdId: DomainId<"household">;
  readonly ownerId: DomainId<"person">;
  readonly incomeId: string;
  readonly employerId: string;
  readonly occurrenceId: string;
  readonly transactionId: AccountingTransactionId;
  readonly bankAccountId: AccountId;
  readonly coverageId: string;
  readonly planId: string;
  readonly electionId: string;
  readonly claimId: string;
  readonly dueAt: Instant;
  readonly periodStart: Instant;
  readonly periodEnd: Instant;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
}
export interface AppliedPayrollHealthWageBase {
  readonly jurisdiction: string;
  readonly regime: "income" | "payroll" | "periodic";
  readonly ruleId: string;
  readonly ruleVersion: string;
  readonly legalPlanSourceId: string;
  readonly legalPlanSourceVersion: string;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
  readonly effectiveFrom: Instant;
  readonly effectiveUntil: Instant;
  /** Bases after existing contribution treatment, before/after this exclusion. */
  readonly before: Money;
  readonly exclusion: Money;
  readonly after: Money;
}
export interface PayrollHealthDeductionEvidence {
  readonly version: "payroll-health-deduction/v1";
  readonly source: PayrollHealthSourceBinding;
  readonly at: Instant;
  readonly gross: Money;
  readonly employeeAmount: Money;
  readonly employerAmount: Money;
  readonly expenseId: DomainId<string>;
  readonly contributions: readonly { readonly id: string; readonly character: string; readonly amount: Money }[];
  readonly withholding: readonly { readonly electionId: string; readonly jurisdiction: string; readonly amount: Money }[];
  readonly deductionInventory: readonly string[];
  readonly appliedJurisdictionWageBases: readonly AppliedPayrollHealthWageBase[];
}
export interface HouseholdPayrollHealthEvidence {
  readonly deduction: PayrollHealthDeductionEvidence;
  readonly memberIds: readonly string[];
}
export type PayrollHealthQualification = { readonly status: "qualified"; readonly deduction: PayrollHealthDeductionEvidence; readonly transaction: AccountingTransaction }
  | { readonly status: "incomplete"; readonly reason: "source_unavailable" | "source_not_qualified" };
export interface PayrollHealthSourceAuthority {
  /** Resolve original wage, complete elections, plan permission and independent
   * dated legal bases. Reconstruct the signed original paycheck, never echo
   * caller evidence or treat source tags as publisher authentication. */
  readonly qualify: (binding: PayrollHealthSourceBinding, context: D2SettlementSourceContext) => PayrollHealthQualification;
}
let payrollHealthSourceAuthority: PayrollHealthSourceAuthority | undefined;
export const registerPayrollHealthSourceAuthority = (authority: PayrollHealthSourceAuthority): void => {
  if (payrollHealthSourceAuthority !== undefined) throw new Error("PAYROLL_HEALTH_SOURCE_AUTHORITY_DUPLICATE");
  payrollHealthSourceAuthority = Object.freeze({ ...authority });
};
export const qualifyPayrollHealthSource = (binding: PayrollHealthSourceBinding, context: D2SettlementSourceContext): PayrollHealthQualification => {
  instant(context.asOf); instant(context.dataCutoff);
  if (binding.publishedAt > context.asOf || binding.knownAt > context.dataCutoff || binding.publishedAt > binding.knownAt)
    return { status: "incomplete", reason: "source_not_qualified" };
  return payrollHealthSourceAuthority?.qualify(freezePayment(binding), Object.freeze({ ...context }))
    ?? { status: "incomplete", reason: "source_unavailable" };
};

/** Structural evidence only. J2 must requalify original A4 inputs and legal
 * obligations before applying credit; these rows never satisfy an RMD. */
export interface RetirementAllocationEvidence {
  readonly allocationId: string;
  readonly approvalId: string;
  readonly obligationId: string;
  readonly satisfiesRmdYear: number;
  readonly sourceAccountId: AccountId;
  readonly amount: Money;
  readonly deadline: Instant;
  readonly firstYear: boolean;
  readonly deferred: boolean;
  readonly ruleVersion: string;
  readonly sourceId: string;
  readonly obligation: {
    readonly personId: DomainId<"person">;
    readonly accountId: AccountId;
    readonly taxYear: number;
    readonly ruleSnapshotId: string;
    readonly required: Money;
  };
}
export interface RetirementDistributionRecord {
  readonly version: "retirement-distribution/v1" | "retirement-distribution/v2";
  readonly nativeHousehold?: NativeHouseholdPostingAttachment;
  readonly transactionId: AccountingTransactionId;
  readonly originalPostingProofId: AccountingTransactionId;
  readonly operationId: string;
  readonly withdrawalId: string;
  readonly authorizationId: string;
  readonly householdId: DomainId<"household">;
  readonly personId: DomainId<"person">;
  readonly sourceAccountId: AccountId;
  readonly destinationAccountId: AccountId;
  readonly effectiveAt: Instant;
  readonly taxYear: number;
  readonly gross: Money;
  readonly netBank: Money;
  readonly withholding: Money;
  readonly withholdingCredits?: readonly { readonly instructionId: string; readonly authorizationId: string;
    readonly jurisdiction: string; readonly destinationId: string; readonly amount: Money }[];
  readonly instrumentFamily: "traditional_ira" | "sep_ira" | "simple_ira" | "workplace_plan";
  readonly taxBucket: "pretax";
  readonly beneficiaryId: null;
  readonly distributionKind: "ordinary_cash";
  readonly source: D2SourceBinding;
  readonly sourceEvidenceFingerprint: string;
  readonly traceIds: readonly CalculationTraceId[];
  readonly allocations: readonly RetirementAllocationEvidence[];
  readonly rmdSatisfaction: "not_applied";
  readonly tax: "incomplete";
}
export type RetirementSourceQualification = { readonly status: "qualified"; readonly distribution: RetirementDistributionRecord }
  | { readonly status: "incomplete"; readonly reason: "source_unavailable" | "source_not_qualified" };
type RetirementSourceObservation = RetirementSourceQualification & {
  /** Independently confirmed pre-event balances, used only for a new posting. */
  readonly cashFrontier?: { readonly sourceCashBefore: Money; readonly bankCashBefore: Money };
};
export interface RetirementDistributionSourceAuthority {
  /** Native postings under the raw custodian contract require a confirmed cash frontier. */
  readonly requiresNativeCashFrontier?: true;
  /** Independently re-evaluate A4 ownership, ordinary cash permission, approvals,
   * available cash/reservations and dates. Never echo the caller's record. */
  readonly qualify: (source: D2SourceBinding, context: D2SettlementSourceContext,
    postingContext?: D2SettlementSourceContext) => RetirementSourceObservation;
}
const retirementPublisherAuthorities = new Map<string, RetirementDistributionSourceAuthority>();
let legacyRetirementSourceAuthority: RetirementDistributionSourceAuthority | undefined;
let historicalRawRetirementRoute: { readonly authority: RetirementDistributionSourceAuthority;
  readonly matches: (source: D2SourceBinding) => boolean } | undefined;
export const registerRetirementDistributionSourceAuthority = (authority: RetirementDistributionSourceAuthority, route?: {
  readonly publisherId: string;
  /** Historical raw receipts predate the native publisher witness. */
  readonly matchesHistoricalRawSource?: (source: D2SourceBinding) => boolean;
}): void => {
  const registered = Object.freeze({ ...authority });
  if (route === undefined) {
    if (legacyRetirementSourceAuthority !== undefined) throw new Error("RETIREMENT_SOURCE_AUTHORITY_DUPLICATE");
    legacyRetirementSourceAuthority = registered;
    return;
  }
  if (!route.publisherId.trim() || retirementPublisherAuthorities.has(route.publisherId) ||
      (route.matchesHistoricalRawSource !== undefined && historicalRawRetirementRoute !== undefined))
    throw new Error("RETIREMENT_SOURCE_AUTHORITY_DUPLICATE");
  retirementPublisherAuthorities.set(route.publisherId, registered);
  if (route.matchesHistoricalRawSource !== undefined)
    historicalRawRetirementRoute = { authority: registered, matches: route.matchesHistoricalRawSource };
};

export interface EducationCashPosting {
  readonly selection: import("../simulation/d2/integration/retirementLifecycle/educationSelection.js").EducationCashSelection;
  readonly run: Pick<RunContext, "runId" | "scenarioId" | "asOf" | "dataCutoff" | "simulationStart" | "simulationEnd">;
  readonly gross: Money;
  readonly basisRecovered: Money;
  readonly planBasisBefore: Money;
  readonly planValueBefore: Money;
  readonly sourceCashBefore: Money;
  readonly bankCashBefore?: Money;
  readonly institution?: { readonly claimId: string; readonly recognitionId: string; readonly liabilityId: string;
    readonly outstandingBefore: Money; readonly originallyBilled: Money };
  readonly federalTaxableEarnings: Money;
  readonly ruleSnapshotId: string;
}

export interface EducationCashObservation {
  readonly posting: EducationCashPosting;
  readonly priorDistributions: readonly Omit<import("../simulation/d2/education/529/types.js").HistoricalDistribution, "source">[];
  readonly priorRothTransfers?: readonly Omit<import("../simulation/d2/education/529/types.js").Historical529RothTransfer, "source">[];
  readonly priorExpenseUses: readonly { readonly operationId: string; readonly claimId: string; readonly economicExpenseId: string;
    readonly paidExpenseId: string; readonly amount: Money; readonly state: "posted" | "pending_authorized" }[];
}
type EducationCashAuthority = (selection: EducationCashPosting["selection"], run: EducationCashPosting["run"],
  observation: D2SettlementSourceContext) => EducationCashObservation;
let educationCashAuthority: EducationCashAuthority | undefined;
export function registerEducationCashAuthority(qualify: EducationCashAuthority): void {
  if (educationCashAuthority !== undefined) throw new Error("EDUCATION_CASH_AUTHORITY_DUPLICATE");
  educationCashAuthority = qualify;
}
export interface EducationRothPosting {
  readonly selection: import("../simulation/d2/integration/retirementLifecycle/educationSelection.js").EducationRothSelection;
  readonly run: EducationCashPosting["run"];
  readonly gross: Money;
  readonly basisRecovered: Money;
  readonly planBasisBefore: Money;
  readonly planValueBefore: Money;
  readonly sourceCashBefore: Money;
  readonly annual: { readonly maximum: Money; readonly used: Money; readonly ruleSnapshotId: string };
  readonly compensation: { readonly maximum: Money; readonly used: Money; readonly ruleSnapshotId: string };
}
export interface EducationRothObservation {
  readonly posting: EducationRothPosting;
  readonly usage: readonly import("../simulation/d2/education/529/rothTransfer/types.js").RothUsage[];
  readonly priorDistributions: EducationCashObservation["priorDistributions"];
}
type EducationRothAuthority = (selection: EducationRothPosting["selection"], run: EducationRothPosting["run"],
  observation: D2SettlementSourceContext) => EducationRothObservation;
let educationRothAuthority: EducationRothAuthority | undefined;
export function registerEducationRothAuthority(qualify: EducationRothAuthority): void {
  if (educationRothAuthority !== undefined) throw new Error("EDUCATION_ROTH_AUTHORITY_DUPLICATE");
  educationRothAuthority = qualify;
}
export interface WorkplaceCashPosting {
  readonly selection: import("../simulation/d2/integration/retirementLifecycle/workplaceSelection.js").WorkplaceCashSelection;
  readonly run: EducationCashPosting["run"];
  readonly sponsorId: string;
  readonly planId: string;
  readonly claimId: string;
  readonly authorizationId: string;
  readonly fundingSourceReferenceId: string;
  readonly sourceAccountId: string;
  readonly amount: Money;
  readonly destinationCashBefore: Money;
  readonly taxBucket: "pretax" | "roth" | "non_roth_after_tax";
  readonly payroll?: { readonly bankAccountId: AccountId; readonly bankOwnerId: string; readonly bankKind: "checking" | "savings";
    readonly bankCashBefore: Money; readonly positionId: PositionId; readonly originalTransactionId: AccountingTransactionId;
    readonly withholding: readonly { readonly jurisdiction: string; readonly amount: Money }[] };
  readonly scopes: readonly { readonly identity: string; readonly sourceKey: string; readonly ruleSnapshotId: string;
    readonly limit: Money; readonly prior: Money }[];
}
export interface WorkplaceCashObservation {
  readonly posting: WorkplaceCashPosting;
  readonly payrollTransaction?: AccountingTransaction;
  readonly usages: readonly HistoricalOperation[];
}
type WorkplaceCashAuthority = (selection: WorkplaceCashPosting["selection"], run: WorkplaceCashPosting["run"],
  observation: D2SettlementSourceContext) => WorkplaceCashObservation;
let workplaceCashAuthority: WorkplaceCashAuthority | undefined;
export function registerWorkplaceCashAuthority(qualify: WorkplaceCashAuthority): void {
  if (workplaceCashAuthority !== undefined) throw new Error("WORKPLACE_CASH_AUTHORITY_DUPLICATE");
  workplaceCashAuthority = qualify;
}
export interface IraConversionPosting {
  readonly selection: import("../simulation/d2/integration/retirementLifecycle/iraConversionSelection.js").IraConversionSelection;
  readonly run: EducationCashPosting["run"];
  readonly authorizationId: string;
  readonly claimId: string;
  readonly gross: Money;
  readonly sourceCashBefore: Money;
  readonly destinationCashBefore: Money;
  readonly permissionRuleId: string;
  readonly characterization: "annual_closeout_required" | "traditional_ira_basis_continuity" | "nondeductible_basis_addition";
  readonly regularCapacity?: { readonly bankKind: "checking" | "savings"; readonly maximum: Money; readonly used: Money;
    readonly compensationMaximum: Money; readonly compensationRuleId: string; readonly deductibleAmount?: Money };
}
export interface IraConversionObservation {
  readonly posting: IraConversionPosting;
  readonly history: readonly { readonly operationId: string; readonly claimId: string; readonly authorizationId: string;
    readonly sourceAccountId: string; readonly destinationAccountId: string; readonly gross: Money }[];
  readonly regularUsage?: readonly { readonly operationId: string; readonly accountId: string; readonly effectiveAt: string;
    readonly character: "traditional_ira" | "roth_ira" | "education_529_roth_transfer"; readonly amount: Money }[];
}
type IraConversionAuthority = (selection: IraConversionPosting["selection"], run: IraConversionPosting["run"],
  observation: D2SettlementSourceContext) => IraConversionObservation;
let iraConversionAuthority: IraConversionAuthority | undefined;
export function registerIraConversionAuthority(qualify: IraConversionAuthority): void {
  if (iraConversionAuthority !== undefined) throw new Error("IRA_CONVERSION_AUTHORITY_DUPLICATE");
  iraConversionAuthority = qualify;
}
export interface D2PostedTransactionProof {
  readonly schemaVersion: "d2-shared/posted-transaction/v1";
  readonly writer: "applyAccountingTransactionAtomically/v1";
  readonly registration: D2PostingRegistration;
  readonly transaction: AccountingTransaction;
}
/** Convenience binding for operations already source-qualified by their owner.
 * Earlier originals can construct D2PostingRegistration directly at posting. */
export const d2SettlementPostingRegistration = (r: D2SettlementReceipt, role: D2PostingRegistration["role"]): D2PostingRegistration => {
  const base = { role, operationId: r.operationId, householdId: r.source.householdId,
    personId: r.source.personId, bankAccountId: r.bankAccountId,
    ...(r.nativeHousehold === undefined ? {} : { nativeHousehold: r.nativeHousehold[role] }) };
  if (r.kind === "heloc_phase_service") return { ...base,
    role: r.originalProof === "principal_only" ? "settlement" : role, kind: r.kind, service: r };
  return r.kind === "fsa_paid_reimbursement"
    ? { ...base, kind: r.kind, planId: r.source.planId, planYearId: r.source.planYearId, memberId: r.source.memberId,
      payeeId: r.source.payeeId, medicalReceiptId: r.source.medicalReceiptId, expensePaymentId: r.source.expensePaymentId }
    : { ...base, kind: r.kind, issuerId: r.source.issuerId, statementId: r.source.statementId, chargeId: r.source.chargeId, liabilityId: r.liabilityId };
};
/** Structural subset of RunContext; state cannot depend on simulation. */
export interface D2SettlementSourceContext { readonly asOf: Instant; readonly dataCutoff: Instant; }
export type D2SourceQualification = { readonly status: "qualified"; readonly receipt: D2SettlementReceipt }
  | { readonly status: "incomplete"; readonly reason: "source_unavailable" | "source_not_qualified" | "original_journal_unavailable" | "posted_journal_unavailable" };
export interface D2SettlementSourceAuthority {
  /** Re-evaluate independent plan/issuer, ownership, approvals and paid evidence.
   * HELOC owners must regenerate proposeHelocPhaseServicing from the original
   * complete checkpoint/history and B1/issuer inputs, separately authenticate
   * the actual BANK debit and fee nature, and reconstruct both signed journals.
   * Returning the caller's record or hash does not implement this contract. */
  readonly qualify: (binding: D2FsaSourceBinding | D2CardSourceBinding | D2HelocSourceBinding, context: D2SettlementSourceContext) => D2SourceQualification;
}
const d2SourceAuthorities = new Map<D2SettlementReceipt["kind"], D2SettlementSourceAuthority>();
/** Composition-root port, not a replaceable per-transition validator. */
export const registerD2SettlementSourceAuthority = (kind: D2SettlementReceipt["kind"], authority: D2SettlementSourceAuthority): void => {
  if (d2SourceAuthorities.has(kind)) throw new Error("D2_SETTLEMENT_SOURCE_AUTHORITY_DUPLICATE");
  d2SourceAuthorities.set(kind, Object.freeze({ ...authority }));
};

type PersonBankOriginalKind = "fsa_paid_reimbursement" | "card_interest_payment";
const personBankOriginalAuthorities = new Map<PersonBankOriginalKind,
  (proof: D2PostedTransactionProof, context: D2SettlementSourceContext) => boolean | Money>();
/** Independently observe a Person BANK original which has no paid receipt yet. */
export const registerPersonBankOriginalAuthority = (kind: PersonBankOriginalKind,
  qualify: (proof: D2PostedTransactionProof, context: D2SettlementSourceContext) => boolean | Money): void => {
  if (personBankOriginalAuthorities.has(kind)) throw new Error("D2_PERSON_BANK_ORIGINAL_AUTHORITY_DUPLICATE");
  personBankOriginalAuthorities.set(kind, qualify);
};
const personBankOriginalKind = (proof: D2PostedTransactionProof): PersonBankOriginalKind | undefined => {
  const r = proof.registration;
  if (r.nativeHousehold || r.role !== "original") return undefined;
  if (r.kind === "fsa_paid_reimbursement" && proof.transaction.type === "fsa_medical_expense_payment") return r.kind;
  if (r.kind === "card_interest_payment" && proof.transaction.type === "issuer_card_charge") return r.kind;
  return undefined;
};

/** Source-specific same-event journal evidence, not a second cash ledger.
 * Domain admission re-evaluates sourceInputs through A1/C2. Portable integrity
 * detects changes; neither this record nor an artifact authenticates publishers.
 */
export interface SsaMedicarePaymentInput {
  readonly nativeHousehold?: NativeHouseholdPostingAttachment;
  readonly payable: SsaPayableEvidence;
  readonly right: ObligationOrRight;
  readonly requests: readonly SsaDeductionRequest[];
  readonly bankAccountId: AccountId;
  readonly bankCashBefore: Money;
  readonly rightSettlementId: SettlementId;
  readonly sourceInputs: unknown;
}
export interface SsaMedicarePaymentRecord extends SsaMedicarePaymentInput {
  readonly version: "ssa-medicare-payment/v1" | "ssa-medicare-payment/v2" | "ssa-medicare-payment/v3" | "ssa-medicare-payment/v4";
  readonly id: string;
  readonly netBank: Money;
  readonly transaction: AccountingTransaction;
  readonly recognitions: readonly RecognitionFact[];
}

interface MedicareRouteDueBase {
  readonly version: "medicare-route-due/v1";
  readonly monthKey: string;
  readonly eventAt: Instant;
}
type MedicareRoutePart = "part_a" | "part_b" | "part_d" | "advantage" | "medigap" | "supplement";
type MedicareRouteNonmonetaryDue = MedicareRouteDueBase & (
  { readonly kind: "inventory"; readonly personId: DomainId<"person">; readonly inventoryDigest: string;
    readonly ssaNonpayment?: { readonly coverage: "zero" | "not_applicable"; readonly evidenceDigest: string; readonly paymentClaimId?: string };
    readonly excluded: readonly { readonly part: MedicareRoutePart; readonly reason: string; readonly sourceId: string }[] }
  | { readonly kind: "zero"; readonly claimId: ClaimId; readonly evidenceDigest: string });
type MedicareRouteBankDue = MedicareRouteDueBase & {
  readonly claimId: ClaimId;
  readonly expenseId: DomainId<"expense">;
  readonly occurrenceId: GeneratedOccurrenceKey;
  readonly physicalClaimId: ClaimId;
};
export type MedicareRouteDueRecord = MedicareRouteNonmonetaryDue | (MedicareRouteDueBase & {
  readonly kind: "ssa";
  readonly paymentClaimId: ClaimId;
  readonly paymentKey: string;
  readonly transactionId: AccountingTransactionId;
  readonly positivePartClaimIds: readonly ClaimId[];
}) | (MedicareRouteBankDue & (
  { readonly kind: "bank_paid"; readonly recognitionTransactionId: AccountingTransactionId;
    readonly settlementTransactionId: AccountingTransactionId }
  | { readonly kind: "bank_unfunded"; readonly recognition: AccountingTransaction }));

export type MedicareRouteDueExpectation =
  | { readonly key: string; readonly record: MedicareRouteNonmonetaryDue }
  | { readonly key: string; readonly eventAt: Instant; readonly kind: "ssa";
    readonly payment: Pick<SsaMedicarePaymentInput, "payable" | "right" | "requests" | "bankAccountId" | "rightSettlementId"> &
      { readonly nativeHousehold: NativeHouseholdPostingAttachment };
    readonly net: Money; readonly positivePartClaimIds: readonly ClaimId[] }
  | { readonly key: string; readonly eventAt: Instant; readonly kind: "bank";
    readonly expense: HouseholdPaidExpenseOriginal & { readonly witness: HouseholdEconomicWitness };
    readonly context: HouseholdBankEventContext; readonly route: HouseholdBankRoutePin;
    readonly payableId: LiabilityId; readonly amount: Money;
    readonly recurrenceId: DomainId<"primitive-instance">; readonly fundingPolicy: FundingPolicy };

interface MedicareRouteRunConfiguration {
  readonly scope: MedicareRouteRunScopeReference;
  readonly descriptors: readonly MedicareRouteMonthDescriptor[];
}
interface MedicareRouteHistoryAuthority {
  readonly qualify: (descriptor: MedicareRouteMonthDescriptor, observation?: D2SettlementSourceContext) =>
    { readonly expected: readonly MedicareRouteDueExpectation[]; readonly verify: () => void; readonly expenseLineage: readonly string[] };
  readonly qualifyRunScope: (context: RunContext, configuration?: MedicareRouteRunConfiguration, householdId?: string) =>
    { readonly verify: VerifyMedicareRunScope; readonly verifyFreshness: () => void };
  readonly observeInheritedScope: (descriptor: MedicareRouteMonthDescriptor, observation: D2SettlementSourceContext) =>
    { readonly reference: MedicareRouteRunScopeReference; readonly selection: MedicareRouteRunSelection;
      readonly verify: VerifyMedicareRunScope; readonly verifyFreshness: () => void };
}
type VerifyMedicareRunScope = (observation?: Pick<D2SettlementSourceContext, "asOf" | "dataCutoff">) => void;
// Boundary observation provenance never grants writer admission. All states
// from one run share the scope verification function and its commitments.
interface MedicareBoundaryScope {
  readonly descriptors: readonly MedicareRouteMonthDescriptor[];
  readonly verify: VerifyMedicareRunScope;
}
const medicareBoundaryScopes = new WeakMap<AuthoritativeStateDraft, MedicareBoundaryScope>();
const inheritedMedicareAddresses = new WeakMap<AuthoritativeStateDraft, readonly MedicareRouteMonthDescriptor[]>();
export const inheritedMedicareOpeningAddresses = (state: AuthoritativeState): readonly MedicareRouteMonthDescriptor[] =>
  inheritedMedicareAddresses.get(state) ?? [];

/** Transported addresses only locate a claimed due-free month. Admission
 * independently checks the owning run, descriptor and exact due census. */
export function restoreInheritedMedicareOpeningAddresses(state: AuthoritativeState, descriptors: readonly MedicareRouteMonthDescriptor[]): void {
  validateRawMedicareValue(descriptors);
  requireMedicareHistory(Array.isArray(descriptors) && descriptors.length > 0 && !inheritedMedicareAddresses.has(state),
    "Expected a new inherited Medicare month address inventory");
  for (const descriptor of descriptors) validateMedicareMonthEnvelope(descriptor);
  inheritedMedicareAddresses.set(state, freezePayment(descriptors));
}
const retainMedicareBoundaryScope = (from: AuthoritativeStateDraft, to: AuthoritativeState): AuthoritativeState => {
  const boundary = medicareBoundaryScopes.get(from);
  if (boundary !== undefined) medicareBoundaryScopes.set(to, boundary);
  const addresses = inheritedMedicareAddresses.get(from);
  if (addresses !== undefined) inheritedMedicareAddresses.set(to, addresses);
  return to;
};
let medicareRouteHistoryAuthority: MedicareRouteHistoryAuthority | undefined;
export function registerMedicareRouteHistoryAuthority(authority: MedicareRouteHistoryAuthority): void {
  if (medicareRouteHistoryAuthority !== undefined) throw new Error("MEDICARE_ROUTE_HISTORY_AUTHORITY_DUPLICATE");
  medicareRouteHistoryAuthority = Object.freeze({ ...authority });
}
// Inward-facing source port: state owns atomic accounting, while the sole
// opt-in adapter owns A1/C2 re-evaluation. Imported receipts fail closed until
// the source owner is available. No caller-provided receipt or callback is
// accepted by the transition itself, and registration cannot be replaced.
let ssaMedicareSourceAuthority: ((inputs: unknown, observation?: D2SettlementSourceContext) => SsaMedicarePaymentInput) | undefined;
let ownsSsaMedicareParticipant: ((participant: object) => boolean) | undefined;
export const registerSsaMedicareSourceAuthority = (qualify: NonNullable<typeof ssaMedicareSourceAuthority>,
  ownsParticipant?: (participant: object) => boolean): void => {
  if (ssaMedicareSourceAuthority !== undefined) throw new Error("SSA_MEDICARE_SOURCE_AUTHORITY_DUPLICATE");
  ssaMedicareSourceAuthority = qualify;
  ownsSsaMedicareParticipant = ownsParticipant;
};
export const isSsaMedicareAuthorityParticipant = (participant: object): boolean => ownsSsaMedicareParticipant?.(participant) === true;
/** Bounded composition-root ports. Factories install private identity
 * predicates once, never a participant ID or codec declaration. */
type HouseholdCallbackOwner = "fsa" | "card" | "heloc_servicing" | "medicare_bank" | "medicare_routes" | "aftertax_premiums" | "retirement_cash" | "heloc_draws" | "b1_heloc_original" | "b1_card_original" | "tax" | "pension" | "fixed_income" | "education_cash" | "education_roth" | "workplace_cash" | "ira_conversion" | "ira_closeout";
const householdCallbackOwners = new Map<HouseholdCallbackOwner, (participant: object) => boolean>();
const callbackOwnerNames: readonly HouseholdCallbackOwner[] = Object.freeze([
  "fsa", "card", "heloc_servicing", "medicare_bank", "medicare_routes", "aftertax_premiums", "retirement_cash", "heloc_draws", "b1_heloc_original", "b1_card_original", "tax", "pension", "fixed_income", "education_cash", "education_roth", "workplace_cash", "ira_conversion", "ira_closeout",
]);
export const registerHouseholdCallbackOwner = (owner: HouseholdCallbackOwner, owns: (participant: object) => boolean): void => {
  if (!callbackOwnerNames.includes(owner) || householdCallbackOwners.has(owner))
    throw new Error("HOUSEHOLD_CALLBACK_OWNER_DUPLICATE_OR_UNKNOWN");
  householdCallbackOwners.set(owner, owns);
};
export const isOwnedHouseholdCallbackParticipant = (participant: object): boolean =>
  isSsaMedicareAuthorityParticipant(participant) || [...householdCallbackOwners.values()].some(owns => owns(participant));
export const isMixedMedicareAuthorityParticipant = (participant: object): boolean =>
  householdCallbackOwners.get("medicare_routes")?.(participant) === true;
export const isConsumerDebtOriginalParticipant = (participant: object): boolean =>
  householdCallbackOwners.get("b1_card_original")?.(participant) === true ||
  householdCallbackOwners.get("b1_heloc_original")?.(participant) === true;
export const isCanonicalTaxParticipant = (participant: object): boolean =>
  householdCallbackOwners.get("tax")?.(participant) === true;
// Only the canonical domain-mechanics composition root installs this predicate.
// Its separate slot leaves ordinary callback ownership and dispatch unchanged.
let ownsDomainMechanicsParticipant: ((participant: object) => boolean) | undefined;
export const registerDomainMechanicsOwnership = (owns: (participant: object) => boolean): void => {
  if (ownsDomainMechanicsParticipant !== undefined) throw new Error("DOMAIN_MECHANICS_OWNERSHIP_DUPLICATE");
  ownsDomainMechanicsParticipant = owns;
};
export const isDomainMechanicsParticipant = (participant: object): boolean => ownsDomainMechanicsParticipant?.(participant) === true;

/** Configuration authority is read even when a caller omits the mixed participant. */
export function qualifyHouseholdMedicareRunScope(context: RunContext,
  participants: readonly { readonly portableCodec?: string; readonly economicInputs: unknown }[],
  householdId?: string) {
  const mixed = participants.filter(participant =>
    isMixedMedicareAuthorityParticipant(participant) || participant.portableCodec === "d2-medicare-routes/v1");
  requireMedicareHistory(mixed.length <= 1 && mixed.every(isMixedMedicareAuthorityParticipant) &&
    (mixed.length === 0 || medicareRouteHistoryAuthority !== undefined), "Expected the exact owned mixed Medicare participant");
  const participant = mixed[0];
  const configuration = participant?.economicInputs as MedicareRouteRunConfiguration | undefined;
  const scope = medicareRouteHistoryAuthority?.qualifyRunScope(context, configuration, householdId);
  return Object.freeze({ participant, configuration, verifyFreshness: () => {
    if (scope !== undefined) scope.verifyFreshness();
    else requireMedicareHistory(medicareRouteHistoryAuthority === undefined, "Medicare run authority changed after admission");
  }, verify: (observation?: Pick<D2SettlementSourceContext, "asOf" | "dataCutoff">) => {
    if (scope !== undefined) scope.verify(observation);
    else medicareRouteHistoryAuthority?.qualifyRunScope(context, configuration, householdId).verify(observation);
  } });
}
const paymentKey = (p: SsaPayableEvidence): string => JSON.stringify([p.householdId, p.recipientId, p.paymentId]);
// Only the canonical SSA writer can stage this exact receipt in its private
// accounting candidate. It observes the sources before staging and again
// before committing. Imported and independently validated receipts still read.
const stagingNativeSsaReceipt = new WeakMap<AuthoritativeState, SsaMedicarePaymentRecord>();
// Exact structural equality also survives independent portable restoration.
const paymentValue = (value: unknown): string => {
  const plain = (v: unknown): unknown => typeof v === "bigint" ? ["bigint", v.toString()]
    : v instanceof Money ? ["USD-money", v.currency.code, v.amount.toString()]
    : Array.isArray(v) ? v.map(plain) : v !== null && typeof v === "object"
      ? "toJSON" in v && typeof v.toJSON === "function" ? plain(v.toJSON())
        : Object.fromEntries(Object.keys(v).sort().map(k => [k, plain((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(plain(value));
};

// Journal and publisher responses normally have the same plain shape. Walk
// both values without allocating sorted copies or rendering every amount.
// Keep the archival serializer for equivalent encodings with different shapes
// and for value types with their own serialization.
const matchingPaymentFields = (left: unknown, right: unknown): boolean => {
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
    return left === right && typeof left !== "function" && typeof left !== "symbol";
  const prototype = Object.getPrototypeOf(left);
  if (prototype !== Object.getPrototypeOf(right)) return false;
  if (prototype === Money.prototype) {
    const a = left as Money, b = right as Money;
    return Object.getPrototypeOf(a.amount) === DecimalAmount.prototype && Object.getPrototypeOf(b.amount) === DecimalAmount.prototype &&
      typeof a.currency.code === "string" && a.currency.code === b.currency.code &&
      (a.amount === b.amount || a.amount.equals(b.amount));
  }
  if (prototype === Array.prototype) {
    const a = left as readonly unknown[], b = right as readonly unknown[];
    if (a.length !== b.length || Object.hasOwn(a, "map") || Object.hasOwn(b, "map") ||
        Object.hasOwn(a, "constructor") || Object.hasOwn(b, "constructor")) return false;
    for (let i = 0; i < a.length; i++) {
      const x = Object.getOwnPropertyDescriptor(a, i), y = Object.getOwnPropertyDescriptor(b, i);
      if (!x || !("value" in x) || !y || !("value" in y) || !matchingPaymentFields(x.value, y.value)) return false;
    }
    return true;
  }
  if ((prototype !== Object.prototype && prototype !== null) || "toJSON" in left || "toJSON" in right) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    // Leave accessors to the serializer so a live value is observed once.
    const a = Object.getOwnPropertyDescriptor(left, key), b = Object.getOwnPropertyDescriptor(right, key);
    if (!a || !("value" in a) || !b?.enumerable || !("value" in b) || !matchingPaymentFields(a.value, b.value)) return false;
  }
  return true;
};

const samePaymentValue = (left: unknown, right: unknown): boolean =>
  matchingPaymentFields(left, right) || paymentValue(left) === paymentValue(right);

export const householdPaidExpenseBinding = ({ expenseId, occurrenceId, claimId, period, recognition, settlement }:
  HouseholdPaidExpenseOriginal): string =>
  sha256(paymentValue(["household-paid-vs2-expense/v2", expenseId, occurrenceId, claimId, period, recognition, settlement]));

const frozenPaymentValues = new WeakSet<object>();
const freezePayment = <T>(v: T): T => {
  if (v === null || typeof v !== "object" || v instanceof Money) return v;
  if (frozenPaymentValues.has(v)) return v;
  if (Array.isArray(v)) {
    const result = Object.freeze(v.map(freezePayment)); frozenPaymentValues.add(result); return result as T;
  }
  if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return v;
  const result = Object.freeze(Object.fromEntries(Object.entries(v).map(([k, x]) => [k, freezePayment(x)])));
  frozenPaymentValues.add(result); return result as T;
};
const paymentInvalid = (message: string): never => failValidation({ severity: "error", code: "SSA_MEDICARE_PAYMENT_INVALID",
  entityType: "ssa_medicare_payment", message });
const validatePaymentSources = (input: SsaMedicarePaymentInput, observation?: D2SettlementSourceContext): void => {
  if (ssaMedicareSourceAuthority === undefined) paymentInvalid("A1/C2 source owner unavailable for this receipt");
  const qualified = ssaMedicareSourceAuthority!(input.sourceInputs, observation);
  const values = (v: SsaMedicarePaymentInput) => ({ payable: v.payable, right: v.right, requests: v.requests,
    bankAccountId: v.bankAccountId, bankCashBefore: v.bankCashBefore, rightSettlementId: v.rightSettlementId, sourceInputs: v.sourceInputs,
    ...(v.nativeHousehold === undefined ? {} : { nativeHousehold: v.nativeHousehold }) });
  if (!samePaymentValue(values(input), values(qualified))) paymentInvalid("Payment differs from requalified A1/C2 source authority");
};
export const isNativeSsaMedicareOriginalInput = (input: unknown): boolean =>
  (input as { readonly mode?: unknown } | null)?.mode === "ssa-medicare-originals/v2";
const mixedSsaSourceMode = "ssa-medicare-route-originals/v1";
interface MixedSsaSourceRef {
  readonly mode: typeof mixedSsaSourceMode;
  readonly monthKey: string;
  readonly monthDigest: string;
  readonly paymentClaimId: string;
}
const isMixedSsaSource = (input: unknown): input is MixedSsaSourceRef =>
  (input as { readonly mode?: unknown } | null)?.mode === mixedSsaSourceMode;
const paymentBatch = (input: SsaMedicarePaymentInput) =>
  input.requests.length === 0 && input.nativeHousehold !== undefined &&
    (isNativeSsaMedicareOriginalInput(input.sourceInputs) || isMixedSsaSource(input.sourceInputs))
    ? prepareSourcedSsaWithoutMedicare(input.payable, input.right)
    : prepareSsaMedicareDeductionProposals(input.payable, input.right, input.requests);

/** State's canonical journal, shared with independently requalifying sources.
 * The atomic transition authenticates the inputs before using this journal. */
export const ssaMedicarePaymentJournal = (input: SsaMedicarePaymentInput): AccountingTransaction => {
  const { conditionalNetPayable, deductionAmount } = paymentBatch(input);
  return ssaMedicareJournal(input, conditionalNetPayable, deductionAmount);
};

/** Tax balances share a stable jurisdiction/year identity across payers. */
export const taxBalanceIds = (jurisdiction: string, year: string) => {
  let hash = 14695981039346656037n;
  for (const character of `${jurisdiction}:${year}`) hash = BigInt.asUintN(64, (hash ^ BigInt(character.codePointAt(0)!)) * 1099511628211n);
  const suffix = (hash & 0xffffffffffffn).toString(16).padStart(12, "0");
  return { liabilityId: domainId("liability", `f15c0000-0000-4000-8a01-${suffix}`), creditPositionId: domainId("position", `f15c0000-0000-4000-8a02-${suffix}`) };
};
const taxCreditUnit = Unit.of("usd_tax_credit");
export function benefitWithholdingLeg(jurisdiction: string, year: string, amount: Money) {
  return createAccountingLeg({ type: "asset", posting: "debit", entityId: taxBalanceIds(jurisdiction, year).creditPositionId,
    amount, quantity: Quantity.parse(amount.amount.toString(), taxCreditUnit) });
}
function ensureBenefitWithholdingPosition(state: AuthoritativeState, bankAccountId: AccountId, jurisdiction: string, year: string) {
  const id = taxBalanceIds(jurisdiction, year).creditPositionId;
  state.positions[id] ??= { id, accountId: bankAccountId, quantity: Quantity.parse("0", taxCreditUnit), price: money("1"), carryingValue: money("0") };
  const position = state.positions[id]!;
  if (position.quantity.unit.code !== taxCreditUnit.code || !position.price.equals(money("1")) ||
      !position.carryingValue.equals(money(position.quantity.amount.toString()))) paymentInvalid("Invalid shared withholding credit position");
  // The position is a household jurisdiction/year receivable. Its BANK
  // container is metadata; two separately funded credits must converge on
  // the same container regardless of their same-instant dispatch order.
  if (bankAccountId < position.accountId) state.positions[id] = { ...position, accountId: bankAccountId };
}

function ssaMedicareJournal(input: Pick<SsaMedicarePaymentInput, "payable" | "bankAccountId">,
  net: Money, deduction: Money): AccountingTransaction {
  return createAccountingTransaction({ id: accountingTransactionId(`ssa-medicare:${input.payable.paymentId}`),
    date: input.payable.paymentAt, type: "ssa_medicare_same_event", legs: [
      ...(net.isZero() ? [] : [createAccountingLeg({ type: "cash", posting: "debit",
        accountId: input.bankAccountId, amount: net, cashFlowClass: "operating" })]),
      ...(deduction.isZero() ? [] : [createAccountingLeg({ type: "expense", posting: "debit", amount: deduction })]),
      ...(input.payable.taxWithholding.status === "verified_positive" ? [benefitWithholdingLeg(
        input.payable.taxWithholding.jurisdiction, input.payable.taxWithholding.taxYear, input.payable.taxWithholding.amount)] : []),
      createAccountingLeg({ type: "income", posting: "credit", amount: input.payable.grossPayable }),
    ] });
}

interface IndexNode<T> {
  readonly key: string;
  readonly value: T;
  readonly left: IndexNode<T> | undefined;
  readonly right: IndexNode<T> | undefined;
  readonly height: number;
  readonly size: number;
  readonly maxEnd?: Instant;
}
const indexHeight = <T>(node: IndexNode<T> | undefined): number => node?.height ?? 0;
const indexSize = <T>(node: IndexNode<T> | undefined): number => node?.size ?? 0;
const indexNode = <T>(key: string, value: T, left?: IndexNode<T>, right?: IndexNode<T>): IndexNode<T> =>
  ({ key, value, left, right, height: 1 + Math.max(indexHeight(left), indexHeight(right)), size: 1 + indexSize(left) + indexSize(right) });
const indexRotateLeft = <T>(node: IndexNode<T>, build = indexNode<T>): IndexNode<T> => {
  const right = node.right!;
  return build(right.key, right.value, build(node.key, node.value, node.left, right.left), right.right);
};
const indexRotateRight = <T>(node: IndexNode<T>, build = indexNode<T>): IndexNode<T> => {
  const left = node.left!;
  return build(left.key, left.value, left.left, build(node.key, node.value, left.right, node.right));
};
const indexBalance = <T>(node: IndexNode<T>, build = indexNode<T>): IndexNode<T> => {
  const difference = indexHeight(node.left) - indexHeight(node.right);
  if (difference > 1) {
    const left = node.left!;
    return indexRotateRight(indexHeight(left.left) >= indexHeight(left.right) ? node
      : build(node.key, node.value, indexRotateLeft(left, build), node.right), build);
  }
  if (difference < -1) {
    const right = node.right!;
    return indexRotateLeft(indexHeight(right.right) >= indexHeight(right.left) ? node
      : build(node.key, node.value, node.left, indexRotateRight(right, build)), build);
  }
  return node;
};

/** Deterministic persistent AVL index. Forking shares the root; updates copy only a logarithmic path. */
export class PersistentStringIndex<T> {
  #root: IndexNode<T> | undefined;
  constructor(entries: Iterable<readonly [string, T]> = []) {
    for (const [key, value] of entries) this.set(key, value);
  }
  get size(): number { return indexSize(this.#root); }
  sharesRoot(other: PersistentStringIndex<T>): boolean { return this.#root === other.#root; }
  fork(): PersistentStringIndex<T> {
    const next = new PersistentStringIndex<T>();
    next.#root = this.#root;
    return next;
  }
  get(key: string): T | undefined {
    let node = this.#root;
    while (node !== undefined) {
      if (key === node.key) return node.value;
      node = key < node.key ? node.left : node.right;
    }
    return undefined;
  }
  hasPrefix(prefix: string): boolean {
    // Ordered lookup avoids materializing an O(history) identity list when
    // verifying absent retirement commitments on every ordinary cash period.
    let node = this.#root;
    while (node !== undefined) {
      if (node.key.startsWith(prefix)) return true;
      node = node.key < prefix ? node.right : node.left;
    }
    return false;
  }
  has(key: string): boolean {
    let node = this.#root;
    while (node !== undefined) {
      if (key === node.key) return true;
      node = key < node.key ? node.left : node.right;
    }
    return false;
  }
  countBefore(key: string): number {
    let count = 0;
    let node = this.#root;
    while (node !== undefined) {
      if (key <= node.key) node = node.left;
      else {
        count += indexSize(node.left) + 1;
        node = node.right;
      }
    }
    return count;
  }
  /** Exact changes between shared roots; unchanged subtrees are never scanned. */
  changesSince(before: PersistentStringIndex<T>): {
    readonly changes: readonly { readonly key: string; readonly before: T | undefined; readonly after: T | undefined }[];
    readonly visitedNodes: number;
  } {
    const findNode = (index: PersistentStringIndex<T>, key: string): IndexNode<T> | undefined => {
      let node = index.#root;
      while (node !== undefined && node.key !== key) node = key < node.key ? node.left : node.right;
      return node;
    };
    const changes = new Map<string, { readonly key: string; readonly before: T | undefined; readonly after: T | undefined }>();
    let visitedNodes = 0;
    const visit = (node: IndexNode<T> | undefined, other: PersistentStringIndex<T>, removals: boolean): void => {
      if (node === undefined) return;
      visitedNodes += 1;
      const counterpart = findNode(other, node.key);
      if (counterpart === node) return;
      if (removals) {
        if (counterpart === undefined) changes.set(node.key, { key: node.key, before: node.value, after: undefined });
      } else if (counterpart === undefined || counterpart.value !== node.value) {
        changes.set(node.key, { key: node.key, before: counterpart?.value, after: node.value });
      }
      visit(node.left, other, removals); visit(node.right, other, removals);
    };
    visit(this.#root, before, false);
    visit(before.#root, this, true);
    return { changes: [...changes.values()].sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0), visitedNodes };
  }
  set(key: string, value: T): void {
    const insert = (node: IndexNode<T> | undefined): IndexNode<T> => {
      if (node === undefined) return indexNode(key, value);
      if (key === node.key) return indexNode(key, value, node.left, node.right);
      return indexBalance(key < node.key
        ? indexNode(node.key, node.value, insert(node.left), node.right)
        : indexNode(node.key, node.value, node.left, insert(node.right)));
    };
    this.#root = insert(this.#root);
  }
  delete(key: string): void {
    const remove = (node: IndexNode<T> | undefined, target: string): IndexNode<T> | undefined => {
      if (node === undefined) return undefined;
      if (target < node.key) return indexBalance(indexNode(node.key, node.value, remove(node.left, target), node.right));
      if (target > node.key) return indexBalance(indexNode(node.key, node.value, node.left, remove(node.right, target)));
      if (node.left === undefined) return node.right;
      if (node.right === undefined) return node.left;
      let successor = node.right;
      while (successor.left !== undefined) successor = successor.left;
      return indexBalance(indexNode(successor.key, successor.value, node.left, remove(node.right, successor.key)));
    };
    this.#root = remove(this.#root, key);
  }
  at(index: number): readonly [string, T] | undefined {
    if (!Number.isSafeInteger(index) || index < 0) return undefined;
    let node = this.#root;
    let remaining = index;
    while (node !== undefined) {
      const leftSize = indexSize(node.left);
      if (remaining === leftSize) return [node.key, node.value];
      if (remaining < leftSize) node = node.left;
      else { remaining -= leftSize + 1; node = node.right; }
    }
    return undefined;
  }
  *entries(): IterableIterator<readonly [string, T]> {
    // Keep the same in-order snapshot without relaying each entry through
    // a generator at every ancestor of the persistent tree.
    const pending: IndexNode<T>[] = [];
    let node = this.#root;
    while (node !== undefined || pending.length > 0) {
      while (node !== undefined) { pending.push(node); node = node.left; }
      const current = pending.pop()!;
      yield [current.key, current.value];
      node = current.right;
    }
  }
}

interface IndexedRecord<T extends object> {
  readonly index: PersistentStringIndex<T>;
  readonly dirty: Set<string>;
  readonly record: Record<string, T>;
}
const indexedRecords = new WeakMap<object, IndexedRecord<object>>();

/** Copy-on-write entity views preserve mutable state APIs without mutating another candidate. */
const indexedRecord = <T extends object>(index: PersistentStringIndex<T>, mutableEntities: boolean,
  changed?: (key: string, previous: T | undefined, next: T | undefined) => void,
  normalize?: (value: T) => T): IndexedRecord<T> => {
  const dirty = new Set<string>();
  const views = new Map<string, T>();
  const entity = (key: string): T | undefined => {
    const value = index.get(key);
    if (value === undefined || !mutableEntities) return value;
    let view = views.get(key);
    if (view === undefined) {
      view = new Proxy({} as T, {
        get: (_target, property) => Reflect.get(index.get(key) ?? {}, property),
        set: (_target, property, replacement) => {
          const next = { ...index.get(key) } as T;
          Reflect.set(next, property, replacement);
          index.set(key, next); dirty.add(key);
          return true;
        },
        ownKeys: () => Reflect.ownKeys(index.get(key) ?? {}),
        getOwnPropertyDescriptor: (_target, property) => {
          const descriptor = Reflect.getOwnPropertyDescriptor(index.get(key) ?? {}, property);
          return descriptor === undefined ? undefined : { ...descriptor, configurable: true };
        },
      });
      views.set(key, view);
    }
    return view;
  };
  const record = new Proxy({} as Record<string, T>, {
    get: (_target, property) => typeof property === "string" && index.has(property) ? entity(property) : undefined,
    set: (_target, property, value: T) => {
      if (typeof property !== "string") return false;
      const next = normalize === undefined ? (mutableEntities ? { ...value } : value) : normalize(value);
      changed?.(property, index.get(property), next);
      index.set(property, next); dirty.add(property); return true;
    },
    deleteProperty: (_target, property) => {
      if (typeof property !== "string") return false;
      changed?.(property, index.get(property), undefined);
      index.delete(property); dirty.add(property); views.delete(property); return true;
    },
    has: (_target, property) => typeof property === "string" && index.has(property),
    ownKeys: () => [...index.entries()].map(([key]) => key),
    getOwnPropertyDescriptor: (_target, property) => typeof property === "string" && index.has(property)
      ? { value: entity(property), writable: true, configurable: true, enumerable: true } : undefined,
  });
  const result = { index, dirty, record };
  indexedRecords.set(record, result as IndexedRecord<object>);
  return result;
};

export type AccountKind = "checking" | "savings" | "cash" | "brokerage" | "retirement" | "other";

export interface AccountState {
  readonly id: AccountId;
  readonly kind: AccountKind;
  readonly ownerId?: DomainId<string>;
  cash: Money;
}

export interface PositionState {
  readonly id: PositionId;
  readonly accountId: AccountId;
  quantity: Quantity;
  readonly price: Money;
  carryingValue: Money;
  readonly fixedIncome?: FixedIncomePositionBasis;
}

/** Source-addressed single owned lot; basis is distinct from carrying value. */
export interface FixedIncomePositionBasis {
  readonly family: FixedIncomeSelection["family"];
  readonly householdId: string;
  readonly instrumentId: string;
  readonly securityId?: string;
  readonly lotId: string;
  readonly basisId: string;
  readonly at: import("../time/index.js").CivilDate;
  readonly basis: Money | null;
  readonly previouslyRecognizedFederalInterest?: Money | null;
  readonly election?: QualifiedFixedIncomeEvent["election"];
}

export interface LiabilityState {
  readonly id: LiabilityId;
  balance: Money;
  readonly rate?: Rate;
}

export interface AuthoritativeIdentityRegistry {
  readonly postedTransactionIds: readonly AccountingTransactionId[];
  readonly recognitionIds: readonly RecognitionId[];
  readonly settlementIds: readonly SettlementId[];
  readonly generatedOccurrenceKeys: readonly GeneratedOccurrenceKey[];
  readonly externalIdempotencyKeys: readonly IdempotencyKey[];
}

/** Committed statutory usage is independent of account balances and later vesting. */
export interface ContributionState {
  readonly source?: "opening";
  readonly id: string;
  readonly at: Instant;
  readonly personId: string;
  readonly accountId: string;
  readonly character: string;
  readonly amount: Money;
  readonly requested?: Money;
  readonly excess?: Money;
  readonly buckets: readonly { readonly identity: string; readonly amount: Money; readonly annualLimit: Money; readonly ruleIds: readonly string[]; readonly usedBefore?: Money; readonly remainingBefore?: Money; readonly facts?: Readonly<Record<string, string | boolean>> }[];
  readonly eligibleDeduction?: Money;
  readonly incomeId?: string;
  readonly employerBenefit?: { readonly positionId: PositionId; readonly vestedAtContribution: Money; readonly contingentAtContribution: Money };
}
export interface ContingentPositionState {
  readonly positionId: PositionId;
  quantity: Quantity;
  carryingValue: Money;
}
export interface AuthoritativeState {
  accounts: Record<string, AccountState>;
  positions: Record<string, PositionState>;
  liabilities: Record<string, LiabilityState>;
  obligations: Record<string, ObligationOrRight>;
  identities: AuthoritativeIdentityRegistry;
  contributions?: Record<string, ContributionState>;
  contingentPositions?: Record<string, ContingentPositionState>;
  ssaMedicarePayments?: Record<string, SsaMedicarePaymentRecord>;
  d2SettlementReceipts?: Record<string, D2SettlementReceipt>;
  d2PostedTransactions?: Record<AccountingTransactionId, D2PostedTransactionProof>;
  retirementDistributionAllocations?: Record<string, RetirementDistributionRecord>;
  fsaRestrictedEvents?: Record<string, FsaRestrictedProof>;
  readonly medicareRouteMonths?: Record<string, MedicareRouteMonthDescriptor>;
  readonly medicareRouteDueCoverage?: Record<string, MedicareRouteDueRecord>;
}

export interface AuthoritativeStateDraft {
  readonly accounts?: Record<string, AccountState>;
  readonly positions?: Record<string, PositionState>;
  readonly liabilities?: Record<string, LiabilityState>;
  readonly obligations?: Record<string, ObligationOrRight>;
  readonly identities?: Partial<AuthoritativeIdentityRegistry>;
  readonly contributions?: Record<string, ContributionState>;
  readonly contingentPositions?: Record<string, ContingentPositionState>;
  readonly ssaMedicarePayments?: Record<string, SsaMedicarePaymentRecord>;
  readonly d2SettlementReceipts?: Record<string, D2SettlementReceipt>;
  readonly d2PostedTransactions?: Record<AccountingTransactionId, D2PostedTransactionProof>;
  readonly retirementDistributionAllocations?: Record<string, RetirementDistributionRecord>;
  readonly fsaRestrictedEvents?: Record<string, FsaRestrictedProof>;
  readonly medicareRouteMonths?: Record<string, MedicareRouteMonthDescriptor>;
  readonly medicareRouteDueCoverage?: Record<string, MedicareRouteDueRecord>;
}

const identityIndexes = new WeakMap<AuthoritativeIdentityRegistry, Record<keyof AuthoritativeIdentityRegistry, PersistentStringIndex<string>>>();
const identityArrays = new WeakMap<object, PersistentStringIndex<string>>();
const identityKinds: readonly (keyof AuthoritativeIdentityRegistry)[] = [
  "postedTransactionIds", "recognitionIds", "settlementIds", "generatedOccurrenceKeys", "externalIdempotencyKeys",
];
const medicareHistoryKeys = ["medicareRouteMonths", "medicareRouteDueCoverage"] as const;
const isMedicareHistoryKey = (key: string): key is typeof medicareHistoryKeys[number] =>
  key === "medicareRouteMonths" || key === "medicareRouteDueCoverage";
export const checkpointRecordKeys = ["accounts", "positions", "liabilities", "obligations", "contributions", "contingentPositions",
  "ssaMedicarePayments", "d2SettlementReceipts", "d2PostedTransactions", "retirementDistributionAllocations", "fsaRestrictedEvents", ...medicareHistoryKeys] as const;
type CheckpointRecordKey = typeof checkpointRecordKeys[number];
export interface AuthoritativeCheckpointDelta {
  readonly records: Readonly<Record<string, { readonly present?: boolean; readonly set: Readonly<Record<string, unknown>>; readonly remove: readonly string[] }>>;
  readonly identities: Readonly<Record<string, { readonly add: readonly string[]; readonly remove: readonly string[] }>>;
}
const checkpointIndex = (state: AuthoritativeState, key: CheckpointRecordKey): PersistentStringIndex<object> => {
  const record = state[key];
  return (record === undefined ? undefined : indexedRecords.get(record)?.index)?.fork()
    ?? new PersistentStringIndex<object>(Object.entries(record ?? {}));
};
/** Private replay roots share persistent indexes. A display window needs
 * only the newly committed keys, never an enumeration of the archived book. */
export function addedHealthEventKeys(before: AuthoritativeState, after: AuthoritativeState) {
  const added = (key: "fsaRestrictedEvents" | "medicareRouteDueCoverage") => {
    if (!after[key]) return [];
    const { changes } = checkpointIndex(after, key).changesSince(checkpointIndex(before, key));
    return changes.flatMap(change => change.before === undefined && change.after !== undefined ? [change.key] : []);
  };
  return { fsa: added("fsaRestrictedEvents"), medicare: added("medicareRouteDueCoverage") };
}

const medicareHistoryInvalid = (message: string): never => failValidation({ severity: "error",
  code: "MEDICARE_ROUTE_HISTORY_NOT_ADMITTED", entityType: "medicare_route", message });
function requireMedicareHistory(value: unknown, message: string): asserts value {
  if (!value) medicareHistoryInvalid(message);
}

const medicareMonthNamespace = "medicare-route-month/v1";
const medicareDueNamespace = "medicare-route-due/v1";
const medicareHistoryNamespaces = [medicareMonthNamespace, medicareDueNamespace] as const;
const medicareHistoryPrefixes = medicareHistoryNamespaces.map(namespace => idempotencyKey(namespace, "x").slice(0, -3));
const isMedicareHistoryIdentity = (id: string) => medicareHistoryPrefixes.some(prefix => id.startsWith(prefix));
const medicareHistoryCommitment = (namespace: typeof medicareHistoryNamespaces[number], key: string, record: object) =>
  idempotencyKey(namespace, sha256(paymentValue([namespace, key, record])));
export const medicareRouteMonthCommitmentKey = (key: string, record: MedicareRouteMonthDescriptor): IdempotencyKey =>
  medicareHistoryCommitment(medicareMonthNamespace, key, record);
export const medicareRouteDueCommitmentKey = (key: string, record: MedicareRouteDueRecord): IdempotencyKey =>
  medicareHistoryCommitment(medicareDueNamespace, key, record);
export const medicareRouteInventoryKey = (householdId: string, personId: string, monthStart: string): string =>
  JSON.stringify(["medicare-inventory", householdId, personId, monthStart]);

function medicareDataEntries(value: object): readonly (readonly [string, unknown])[] {
  requireMedicareHistory(value !== null && typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)), "Expected a plain archive record");
  return Reflect.ownKeys(value).map(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    requireMedicareHistory(typeof key === "string" && field?.enumerable && Object.hasOwn(field, "value") &&
      field.value !== undefined, "Expected own archive data fields");
    return [key, field.value] as const;
  });
}

function validateRawMedicareValue(value: unknown, ancestors = new Set<object>()): void {
  if (typeof value === "string") return;
  if (value instanceof Money) {
    const field = (object: object, key: string) => Object.getOwnPropertyDescriptor(object, key)?.value;
    const amount = field(value, "amount"), currency = field(value, "currency");
    requireMedicareHistory(Object.getPrototypeOf(value) === Money.prototype && Object.isFrozen(value) &&
      Reflect.ownKeys(value).length === 2 && amount instanceof DecimalAmount && Object.isFrozen(amount) &&
      Reflect.ownKeys(amount).length === 0 && Object.getPrototypeOf(amount) === DecimalAmount.prototype &&
      currency instanceof Currency && Object.getPrototypeOf(currency) === Currency.prototype &&
      Object.isFrozen(currency) && Reflect.ownKeys(currency).length === 2 &&
      field(currency, "code") === "USD" && field(currency, "minorUnitScale") === 2 &&
      amount.fitsScale(2) && !value.isNegative(), "Expected canonical unsigned USD");
    return;
  }
  requireMedicareHistory(value !== null && typeof value === "object" && !ancestors.has(value), "Invalid archive value");
  ancestors.add(value);
  if (Array.isArray(value)) {
    requireMedicareHistory(Object.getPrototypeOf(value) === Array.prototype &&
      Reflect.ownKeys(value).length === value.length + 1, "Expected a dense archive array");
    for (let i = 0; i < value.length; i++) {
      const field = Object.getOwnPropertyDescriptor(value, i);
      requireMedicareHistory(field?.enumerable && Object.hasOwn(field, "value"), "Invalid archive array element");
      validateRawMedicareValue(field.value, ancestors);
    }
  } else {
    for (const [, child] of medicareDataEntries(value)) validateRawMedicareValue(child, ancestors);
  }
  ancestors.delete(value);
}

const medicareHistoryWrite = (): never => medicareHistoryInvalid("Medicare route history is archive-only");
const readOnlyMedicareIndex = <T extends object>(index: PersistentStringIndex<T>): Record<string, T> => {
  const indexed = indexedRecord(index, false, medicareHistoryWrite);
  const record = new Proxy(indexed.record, { defineProperty: () => false, setPrototypeOf: () => false,
    preventExtensions: () => false });
  indexedRecords.set(record, { ...indexed, record });
  medicareHistoryMaps.add(record);
  return record;
};
function lockMedicareHistoryMaps(state: AuthoritativeState): void {
  for (const key of medicareHistoryKeys) {
    if (Object.hasOwn(state, key)) Object.defineProperty(state, key, { writable: false, configurable: false });
  }
}
function copyMedicareHistoryMap<T extends object>(map: Record<string, T>): Record<string, T> {
  const indexed = indexedRecords.get(map);
  if (indexed && medicareHistoryMaps.has(map)) return readOnlyMedicareIndex(indexed.index.fork() as PersistentStringIndex<T>);
  const entries = medicareDataEntries(map).map(([key, value]) => {
    validateRawMedicareValue(value);
    return [key, freezePayment(value as T)] as const;
  });
  return readOnlyMedicareIndex(new PersistentStringIndex(entries));
}
const medicareHistoryMaps = new WeakSet<object>();
function copyMedicareHistory(draft: AuthoritativeStateDraft): Pick<AuthoritativeState, typeof medicareHistoryKeys[number]> {
  return Object.fromEntries(medicareHistoryKeys.flatMap(key => {
    if (!(key in draft)) return [];
    const field = Object.getOwnPropertyDescriptor(draft, key);
    requireMedicareHistory(field?.enumerable && Object.hasOwn(field, "value") && field.value !== undefined,
      "Expected an own Medicare archive map");
    return [[key, copyMedicareHistoryMap(field.value as Record<string, object>)]];
  }));
}

// Refuse presence, including explicitly undefined fields on untrusted inputs.
export function assertMedicareRouteHistoryRuntimeInactive(state: AuthoritativeStateDraft): void {
  requireMedicareHistory(medicareHistoryKeys.every(key => !(key in state)), "Medicare route history requires a future execution mode");
  const ids = state.identities?.externalIdempotencyKeys;
  if (ids !== undefined) {
    const index = identityArrays.get(ids);
    requireMedicareHistory(index ? !medicareHistoryPrefixes.some(prefix => index.hasPrefix(prefix)) :
      !ids.some(isMedicareHistoryIdentity), "Medicare route commitment outside the archive");
  }
}

export function assertMedicareRouteHistoryPreserved(before: AuthoritativeState, after: AuthoritativeState): void {
  if (medicareHistoryKeys.every(key => !(key in before))) return;
  for (const key of medicareHistoryKeys) {
    for (const { before: prior, after: next } of checkpointIndex(after, key).changesSince(checkpointIndex(before, key)).changes) {
      requireMedicareHistory(prior === undefined || next !== undefined && samePaymentValue(prior, next), "Committed Medicare route history changed");
    }
  }
  const prior = identityArrays.get(before.identities.externalIdempotencyKeys);
  const next = identityArrays.get(after.identities.externalIdempotencyKeys);
  const removed = prior && next
    ? next.changesSince(prior).changes.filter(c => c.after === undefined).map(c => c.key)
    : before.identities.externalIdempotencyKeys.filter(key => isMedicareHistoryIdentity(key) && !after.identities.externalIdempotencyKeys.includes(key));
  requireMedicareHistory(!removed.some(isMedicareHistoryIdentity), "Committed Medicare route identity was removed");
}

/** Only the selected mixed operation may append due coverage. Ordinary
 * candidates must retain the very same archive roots. */
export function assertOrdinaryWorkPreservesMedicareArchive(before: AuthoritativeState, after: AuthoritativeState): void {
  requireMedicareHistory(medicareHistoryKeys.every(key => Object.hasOwn(before, key) === Object.hasOwn(after, key) &&
    checkpointIndex(before, key).sharesRoot(checkpointIndex(after, key))), "Ordinary household work changed the admitted Medicare archive");
  const prior = medicareIdentityIndex(before, "externalIdempotencyKeys");
  const next = medicareIdentityIndex(after, "externalIdempotencyKeys");
  requireMedicareHistory(!next.changesSince(prior).changes.some(change => isMedicareHistoryIdentity(change.key)),
    "Ordinary household work changed a Medicare archive commitment");

  // A scheduler-owned fork can keep the prior structural admission when its
  // actual changes leave every source-bound dependency intact. The period
  // frontier and outward release still observe their independent publishers.
  const root = medicareCandidateRoots.get(before);
  if (root === undefined || medicareCandidateRoots.get(after) !== root) return;
  const admission = exactMedicareAdmission(before);
  if (admission === undefined) return;
  const structure = medicareHistoryStructure(after);
  if (structure && medicareAffectedMonths(admission.structure, structure, admission.dependencies).size === 0)
    medicareAdmissions.set(after, { structure, dependencies: admission.dependencies });
}

const medicareParts: readonly MedicareRoutePart[] = ["advantage", "medigap", "part_a", "part_b", "part_d", "supplement"];
const medicarePartKey = (month: MedicareRouteMonthDescriptor, person: string, part: string): string =>
  JSON.stringify(["medicare", month.reference.query.householdId, person, part, month.reference.query.period.start]);
const medicareToken = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.trim() === value;
const medicareDigest = (value: unknown): boolean => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const orderedMedicareKeys = (ids: readonly string[]): boolean => ids.every((id, i) => i === 0 || ids[i - 1]! < id);
function validateMedicareFields(value: object, names: string): void {
  const fields = medicareDataEntries(value);
  const allowed = new Set(names.split(" "));
  requireMedicareHistory(fields.length === allowed.size && fields.every(([field]) => allowed.has(field)), "Unexpected Medicare route record fields");
}
function validateMedicareMonthEnvelope(month: MedicareRouteMonthDescriptor, key?: string): void {
  validateMedicareFields(month, "version monthKey reference runId scenarioId eventPlanDigest ssa bank digest");
  validateMedicareFields(month.reference, "version publisherId sourceId revisionId digest historyDigest query");
  validateMedicareFields(month.reference.query, "householdId period asOf dataCutoff");
  const { householdId, period, asOf, dataCutoff } = month.reference.query;
  validateMedicareFields(period, "start endExclusive");
  const start = civilDate(period.start), end = civilDate(period.endExclusive);
  const next = new Date(`${start}T00:00:00.000Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  requireMedicareHistory(month.version === medicareMonthNamespace && month.reference.version === "medicare-route-original/v1" &&
    [month.reference.publisherId, month.reference.sourceId, month.reference.revisionId].every(medicareToken) &&
    medicareDigest(month.reference.digest) && medicareDigest(month.reference.historyDigest) &&
    Array.isArray(month.ssa) && Array.isArray(month.bank) &&
    domainId("household", householdId) === householdId &&
    domainId("run", month.runId) === month.runId && domainId("scenario", month.scenarioId) === month.scenarioId &&
    start.endsWith("-01") && next.toISOString().slice(0, 10) === end && instant(dataCutoff) <= instant(asOf) &&
    (key === undefined || key === month.monthKey) && month.monthKey === JSON.stringify(["medicare-month", householdId, period.start]) &&
    medicareDigest(month.digest) && medicareDigest(month.eventPlanDigest), "Invalid canonical Medicare month address");
  for (const event of month.ssa) {
    validateMedicareFields(event, "paymentClaimId ssaPublisherId medicarePublisherId bankAccountId eventId eventAt personId ssaOriginal medicareOriginal bankRoute");
    for (const original of [event.ssaOriginal, event.medicareOriginal]) {
      validateMedicareFields(original, "publisherId sourceId revisionId issuer digest historyDigest");
    }
  }
  for (const event of month.bank) {
    validateMedicareFields(event, "claimId expenseId source bankAccountId eventId eventAt personId payerId physicalClaimId expenseDigest bankRoute");
    validateMedicareFields(event.source, "version bank original beneficiary");
    validateMedicareFields(event.source.bank, "publisherId sourceId");
    validateMedicareFields(event.source.original, "version family publisherId sourceId revisionId digest");
  }
  for (const event of [...month.ssa, ...month.bank]) {
    const ownerField = Object.hasOwn(event.bankRoute, "personOwnerId") ? " personOwnerId" : "";
    validateMedicareFields(event.bankRoute, `version accountKind publisherId sourceId revisionId digest${ownerField}`);
    requireMedicareHistory(medicareToken(event.eventId) && instant(event.eventAt) &&
      domainId("person", event.personId) === event.personId &&
      domainId("account", event.bankAccountId) === event.bankAccountId, "Invalid Medicare event envelope");
  }
}
const medicareDueFields = {
  inventory: "personId inventoryDigest excluded",
  zero: "claimId evidenceDigest",
  ssa: "paymentClaimId paymentKey transactionId positivePartClaimIds",
  bank_paid: "claimId expenseId occurrenceId physicalClaimId recognitionTransactionId settlementTransactionId",
  bank_unfunded: "claimId expenseId occurrenceId physicalClaimId recognition",
} as const;
function medicarePartIdentity(month: MedicareRouteMonthDescriptor, id: string): string {
  requireMedicareHistory(medicareToken(id) && id.startsWith("["), "Invalid canonical Part identity");
  const value: unknown = JSON.parse(id);
  requireMedicareHistory(Array.isArray(value) && value.length === 5 && typeof value[2] === "string" &&
    domainId("person", value[2]) === value[2] && medicareParts.includes(value[3]) &&
    id === medicarePartKey(month, value[2], value[3]), "Medicare Part identity differs from its household month");
  return value[2];
}

function checkBankDueState(state: AuthoritativeState, row: Extract<MedicareRouteDueRecord, { kind: "bank_paid" | "bank_unfunded" }>,
  context: Pick<HouseholdBankEventContext, "householdId" | "personId" | "bankAccountId" | "eventAt" | "eventId">,
  route: HouseholdBankRoutePin, payableId: LiabilityId, amount: Money, recognition: AccountingTransaction): void {
  const account = state.accounts[context.bankAccountId], payable = state.liabilities[payableId];
  const claim = state.obligations[row.physicalClaimId];
  const recognitionKey = recognitionId(`recognition:expense:${row.expenseId}:${context.eventAt}`);
  const settlementKey = settlementId(`settlement:${row.physicalClaimId}`);
  const tx = accountingTransactionId(`tx:${settlementKey}`);
  const ids = state.identities;
  requireMedicareHistory(account?.id === context.bankAccountId && account.ownerId === context.householdId &&
    route.personOwnerId === undefined && account.kind === route.accountKind && account.cash.currency.equals(USD) &&
    account.cash.amount.fitsScale(2) && payable?.id === payableId && payable.balance.currency.equals(USD) &&
    payable.balance.amount.fitsScale(2) && amount.currency.equals(USD) &&
    amount.amount.fitsScale(2) && amount.isPositive() && claim?.kind === "obligation" &&
    claim.id === row.physicalClaimId && claim.category === "expense_payable" &&
    claim.economicOwnerId === context.personId && claim.balanceEntityId === payableId &&
    claim.originatingRecognitionId === recognitionKey && claim.recognizedAt === context.eventAt && claim.dueAt === undefined &&
    claim.originalAmount.equals(amount) && row.eventAt === context.eventAt &&
    row.physicalClaimId === `obligation:${recognitionKey}` && context.eventId === settlementKey &&
    samePaymentValue(claim.traceRefs, recognition.traceRefs) &&
    recognition.id === `tx:recognition:${recognitionKey}` &&
    ids.recognitionIds.includes(recognitionKey) && ids.postedTransactionIds.includes(recognition.id) &&
    ids.generatedOccurrenceKeys.includes(row.occurrenceId) && state.d2PostedTransactions?.[recognition.id] === undefined,
  "BANK due coverage lacks the unique committed recognition, claim or occurrence");
  const proof = state.d2PostedTransactions?.[tx];
  if (row.kind === "bank_paid") {
    requireMedicareHistory(row.recognitionTransactionId === recognition.id && row.settlementTransactionId === tx &&
      claim.outstandingAmount.isZero() && claim.settlementIds.length === 1 && claim.settlementIds[0] === settlementKey &&
      ids.settlementIds.includes(settlementKey) && ids.postedTransactionIds.includes(tx) &&
      proof?.registration.kind === "household_domain" && proof.registration.evidence.version === "household-domain-posting/v2" &&
      proof.transaction.id === tx, "Paid BANK coverage lacks its unique paid-v2 settlement");
  } else {
    requireMedicareHistory(claim.outstandingAmount.equals(amount) && claim.settlementIds.length === 0 &&
      !ids.settlementIds.includes(settlementKey) && !ids.postedTransactionIds.includes(tx) && proof === undefined,
    "Unfunded BANK coverage must carry the full outstanding amount without settlement");
  }
}

function validateMedicareBankStructure(state: AuthoritativeState, month: MedicareRouteMonthDescriptor,
  row: Extract<MedicareRouteDueRecord, { kind: "bank_paid" | "bank_unfunded" }>, event: MedicareRouteMonthDescriptor["bank"][number]): void {
  const proof = row.kind === "bank_paid" ? state.d2PostedTransactions?.[row.settlementTransactionId] : undefined;
  const claim = state.obligations[row.physicalClaimId];
  requireMedicareHistory(event && claim?.balanceEntityId && event.expenseId === row.expenseId &&
    domainId("expense", row.expenseId) === row.expenseId && event.physicalClaimId === row.physicalClaimId &&
    event.personId === medicarePartIdentity(month, row.claimId) && medicareToken(row.occurrenceId),
  "Invalid BANK due address");
  const c = { householdId: domainId("household", month.reference.query.householdId), personId: domainId("person", event.payerId),
    bankAccountId: event.bankAccountId, eventAt: event.eventAt, eventId: event.eventId,
    direction: "debit" as const, runId: month.runId, asOf: month.reference.query.asOf, dataCutoff: month.reference.query.dataCutoff };
  const payableId = domainId("liability", claim.balanceEntityId);
  const { traceRefs, originalAmount } = claim;
  const expected = createAccountingTransaction({
    id: accountingTransactionId(`tx:recognition:${claim.originatingRecognitionId}`),
    date: c.eventAt, type: "expense_recognition", ...(traceRefs === undefined ? {} : { traceRefs }),
    legs: [
      createAccountingLeg({ type: "expense", posting: "debit", amount: originalAmount, ...(traceRefs === undefined ? {} : { traceRefs }) }),
      createAccountingLeg({ type: "liability", posting: "credit", entityId: payableId, amount: originalAmount,
        ...(traceRefs === undefined ? {} : { traceRefs }) }),
    ],
  });
  if (row.kind === "bank_unfunded") {
    requireMedicareHistory(samePaymentValue(row.recognition, expected), "Unfunded BANK recognition differs from its committed claim");
  } else {
    requireMedicareHistory(proof?.registration.kind === "household_domain" &&
      samePaymentValue(proof.registration.evidence.context, c) &&
      samePaymentValue(proof.registration.evidence.route, event.bankRoute), "Paid BANK proof has a different event or BANK permission");
  }
  checkBankDueState(state, row, c, event.bankRoute, payableId, originalAmount, expected);
}

interface MedicareHistoryStructure {
  readonly months: PersistentStringIndex<MedicareRouteMonthDescriptor>;
  readonly rows: PersistentStringIndex<MedicareRouteDueRecord>;
  readonly byMonth: PersistentStringIndex<PersistentStringIndex<MedicareRouteDueRecord>>;
  readonly identities: PersistentStringIndex<string>;
  readonly commitments: PersistentStringIndex<string>;
  readonly unique: PersistentStringIndex<string>;
  readonly bankPartClaims: PersistentStringIndex<PersistentStringIndex<string>>;
  readonly dependencies: MedicareDependencies;
  readonly references: readonly PersistentStringIndex<object>[];
  readonly identityReferences: readonly PersistentStringIndex<string>[];
}
const medicareStructures = new WeakMap<AuthoritativeState, MedicareHistoryStructure>();
const medicareReferenceKeys = ["accounts", "liabilities", "obligations", "ssaMedicarePayments", "d2PostedTransactions"] as const;
type MedicareDependencyScope = typeof medicareReferenceKeys[number] | keyof AuthoritativeIdentityRegistry | "bankPart";
type MedicareDependency = readonly [MedicareDependencyScope, string];
type MedicareDependencies = PersistentStringIndex<PersistentStringIndex<string>>;
interface MedicareHistoryAdmission {
  readonly structure: MedicareHistoryStructure;
  readonly dependencies: MedicareDependencies;
}
const medicareAdmissions = new WeakMap<AuthoritativeState, MedicareHistoryAdmission>();

function bindMedicareDependency(dependencies: MedicareDependencies, month: string, scope: MedicareDependencyScope, id: string): void {
  const key = JSON.stringify([scope, id]);
  const previous = dependencies.get(key);
  if (previous?.has(month)) return;
  const dependents = previous?.fork() ?? new PersistentStringIndex<string>();
  dependents.set(month, month);
  dependencies.set(key, dependents);
}

function medicareReferenceChanged(key: typeof medicareReferenceKeys[number], before: object | undefined, after: object | undefined): boolean {
  if (before === undefined || after === undefined) return true;
  if (key === "accounts") {
    const a = before as AccountState, b = after as AccountState;
    return a.id !== b.id || a.kind !== b.kind || a.ownerId !== b.ownerId || !a.cash.currency.equals(b.cash.currency);
  }
  if (key === "liabilities") {
    const a = before as LiabilityState, b = after as LiabilityState;
    return a.id !== b.id || !a.balance.currency.equals(b.balance.currency);
  }
  return !samePaymentValue(before, after);
}

function medicareAffectedMonths(before: Pick<MedicareHistoryStructure, "references" | "identityReferences" | "bankPartClaims" | "dependencies">,
  after: Pick<MedicareHistoryStructure, "references" | "identityReferences" | "bankPartClaims">,
  sourceDependencies?: MedicareDependencies): Set<string> {
  const affected = new Set<string>();
  const include = (scope: MedicareDependencyScope, id: string) => {
    const key = JSON.stringify([scope, id]);
    for (const [month] of before.dependencies.get(key)?.entries() ?? []) affected.add(month);
    for (const [month] of sourceDependencies?.get(key)?.entries() ?? []) affected.add(month);
  };
  after.references.forEach((root, i) => {
    const field = medicareReferenceKeys[i]!;
    for (const change of root.changesSince(before.references[i]!).changes) {
      if (medicareReferenceChanged(field, change.before, change.after)) include(field, change.key);
    }
  });
  after.identityReferences.forEach((root, i) => {
    for (const change of root.changesSince(before.identityReferences[i]!).changes) include(identityKinds[i]!, change.key);
  });
  for (const change of after.bankPartClaims.changesSince(before.bankPartClaims).changes)
    if (change.before === undefined || change.after === undefined || change.after.changesSince(change.before).changes.length !== 0)
      include("bankPart", change.key);
  return affected;
}

function medicareIdentityIndex(state: AuthoritativeState, kind: keyof AuthoritativeIdentityRegistry): PersistentStringIndex<string> {
  const ids = state.identities[kind];
  return identityArrays.get(ids)?.fork() ?? new PersistentStringIndex(ids.map(id => [id, id] as const));
}

// A structural validation can advance its own baseline. Source admission
// stays bound to the exact roots that passed the independent final checks.
function matchesMedicareAdmission(state: AuthoritativeState, { structure }: MedicareHistoryAdmission): boolean {
  return structure.months.sharesRoot(checkpointIndex(state, "medicareRouteMonths") as typeof structure.months) &&
      structure.rows.sharesRoot(checkpointIndex(state, "medicareRouteDueCoverage") as typeof structure.rows) &&
      medicareReferenceKeys.every((key, i) => structure.references[i]!.sharesRoot(checkpointIndex(state, key))) &&
      identityKinds.every((kind, i) => structure.identityReferences[i]!.sharesRoot(medicareIdentityIndex(state, kind)));
}

function exactMedicareAdmission(state: AuthoritativeState): MedicareHistoryAdmission | undefined {
  const admission = medicareAdmissions.get(state);
  return admission && matchesMedicareAdmission(state, admission) ? admission : undefined;
}

function medicarePartAbsence(month: MedicareRouteMonthDescriptor, part: string): readonly MedicareDependency[] {
  const { householdId, period } = month.reference.query;
  const [, , beneficiaryId, name] = JSON.parse(part) as [string, string, string, MedicareRoutePart];
  return [
    ["obligations", part],
    ["recognitionIds", recognitionId(`medicare-recognition:${part}`)],
    ["settlementIds", settlementId(`medicare-settlement:${part}`)],
    ["externalIdempotencyKeys", ssaMedicarePartMonthKey(householdId, beneficiaryId, name, period.start)],
  ];
}

function medicareActualContains(state: AuthoritativeState, bankPartClaims: MedicareHistoryStructure["bankPartClaims"],
  [scope, id]: MedicareDependency): boolean {
  switch (scope) {
    case "bankPart": return bankPartClaims.has(id);
    case "accounts": return state.accounts[id] !== undefined;
    case "liabilities": return state.liabilities[id] !== undefined;
    case "obligations": return state.obligations[id] !== undefined;
    case "ssaMedicarePayments": return state.ssaMedicarePayments?.[id] !== undefined;
    case "d2PostedTransactions": return state.d2PostedTransactions?.[id as AccountingTransactionId] !== undefined;
    default: return (state.identities[scope] as readonly string[]).includes(id);
  }
}
function updateMedicareBankParts(bankPartClaims: MedicareHistoryStructure["bankPartClaims"], key: string,
  claim: ObligationOrRight | undefined, present: boolean): void {
  const prefix = "d2:medicare-bank-key:";
  for (const { traceId } of claim?.traceRefs ?? []) {
    if (!traceId.startsWith(prefix)) continue;
    const part = traceId.slice(prefix.length);
    const claims = bankPartClaims.get(part)?.fork() ?? new PersistentStringIndex<string>();
    if (present) claims.set(key, key);
    else claims.delete(key);
    if (claims.size > 0) bankPartClaims.set(part, claims);
    else bankPartClaims.delete(part);
  }
}

function medicareBankParts(state: AuthoritativeState): MedicareHistoryStructure["bankPartClaims"] {
  const parts = new PersistentStringIndex<PersistentStringIndex<string>>();
  for (const [key, claim] of Object.entries(state.obligations)) updateMedicareBankParts(parts, key, claim, true);
  return parts;
}

function validateMedicareSsaStructure(state: AuthoritativeState, row: Extract<MedicareRouteDueRecord, { kind: "ssa" }>,
  event: MedicareRouteMonthDescriptor["ssa"][number]): void {
  const actual = state.ssaMedicarePayments?.[row.paymentKey];
  const proof = state.d2PostedTransactions?.[row.transactionId];
  const a = actual?.nativeHousehold;
  requireMedicareHistory(event && actual && a &&
    (actual.version === "ssa-medicare-payment/v4" ? isMixedSsaSource(actual.sourceInputs) : isNativeSsaMedicareOriginalInput(actual.sourceInputs)) &&
    event.eventAt === row.eventAt && event.eventId === row.transactionId &&
    actual.payable.paymentAt === row.eventAt && actual.payable.recipientId === event.personId &&
    actual.payable.paymentId === row.paymentClaimId && paymentKey(actual.payable) === row.paymentKey &&
    actual.bankAccountId === event.bankAccountId && samePaymentValue(a.route, event.bankRoute) &&
    samePaymentValue(actual.requests.map(r => r.claim.id).sort(), row.positivePartClaimIds) &&
    actual.transaction.id === row.transactionId && proof?.registration.kind === "ssa_medicare_payment" &&
    proof.registration.paymentKey === row.paymentKey && samePaymentValue(proof.registration.nativeHousehold, a) &&
    samePaymentValue(proof.transaction, actual.transaction) && state.identities.postedTransactionIds.includes(row.transactionId),
  "SSA coverage lacks the committed native payment, deduction set or journal");
}

function medicareHistoryStructure(state: AuthoritativeState): MedicareHistoryStructure | undefined {
  const prior = medicareStructures.get(state);
  if (prior !== undefined && checkpointSnapshots.has(state)) return prior;
  const fields = medicareHistoryKeys.map(key => Object.getOwnPropertyDescriptor(state, key));
  requireMedicareHistory(fields.every((field, i) => field === undefined
    ? !(medicareHistoryKeys[i]! in state)
    : field.enumerable && Object.hasOwn(field, "value") && field.value), "Invalid Medicare archive fields");
  if (fields.every(field => field === undefined) && prior === undefined) {
    assertMedicareRouteHistoryRuntimeInactive(state);
    return undefined;
  }
  requireMedicareHistory(fields.every(field => field !== undefined), "Both Medicare archive maps are required");
  for (const field of fields) {
    if (!medicareHistoryMaps.has(field!.value)) {
      for (const [, value] of medicareDataEntries(field!.value)) validateRawMedicareValue(value);
    }
  }
  const months = checkpointIndex(state, "medicareRouteMonths") as PersistentStringIndex<MedicareRouteMonthDescriptor>;
  const rows = checkpointIndex(state, "medicareRouteDueCoverage") as PersistentStringIndex<MedicareRouteDueRecord>;
  requireMedicareHistory(months.size > 0 && rows.size > 0, "Medicare archive maps must both be nonempty");
  const identities = medicareIdentityIndex(state, "externalIdempotencyKeys");
  const references = medicareReferenceKeys.map(key => checkpointIndex(state, key));
  const identityReferences = identityKinds.map(kind => medicareIdentityIndex(state, kind));
  const mutableReferences = medicareReferenceKeys.some(key => state[key] !== undefined && !indexedRecords.has(state[key]!));
  if (prior !== undefined && !mutableReferences && fields.every(field => medicareHistoryMaps.has(field!.value)) &&
      months.sharesRoot(prior.months) && rows.sharesRoot(prior.rows) &&
      references.every((root, i) => root.sharesRoot(prior.references[i]!)) &&
      identityReferences.every((root, i) => root.sharesRoot(prior.identityReferences[i]!))) return prior;
  const monthChanges = months.changesSince(prior?.months ?? new PersistentStringIndex()).changes;
  const rowChanges = rows.changesSince(prior?.rows ?? new PersistentStringIndex()).changes;
  requireMedicareHistory(monthChanges.every(c => c.before === undefined) && rowChanges.every(c => c.before === undefined),
    "Committed Medicare archive rows were replaced or removed");
  const identitiesChanged = identities.changesSince(prior?.identities ?? new PersistentStringIndex()).changes
    .filter(c => isMedicareHistoryIdentity(c.key));
  const commitments = prior?.commitments.fork() ?? new PersistentStringIndex<string>();
  const unique = prior?.unique.fork() ?? new PersistentStringIndex<string>();
  const bankPartClaims = prior?.bankPartClaims.fork() ?? new PersistentStringIndex<PersistentStringIndex<string>>();
  const dependencies = prior?.dependencies.fork() ?? new PersistentStringIndex<PersistentStringIndex<string>>();
  const byMonth = prior?.byMonth.fork() ?? new PersistentStringIndex<PersistentStringIndex<MedicareRouteDueRecord>>();
  const claimExclusive = (scope: string, id: string) => {
    const key = JSON.stringify([scope, id]);
    requireMedicareHistory(!unique.has(key), "Duplicate Medicare Part, physical identity or exclusion");
    unique.set(key, id);
  };
  const bind = (identity: IdempotencyKey) => {
    requireMedicareHistory(identities.has(identity) && !commitments.has(identity), "Missing or duplicate Medicare archive commitment");
    commitments.set(identity, identity);
  };
  const obligationChanges = references[2]!.changesSince(prior?.references[2] ?? new PersistentStringIndex()).changes;
  const nonmonetary = (id: string) => unique.has(JSON.stringify(["nonmonetary", id]));
  const bankCanonicalPart = (id: string) => unique.has(JSON.stringify(["bankCanonicalPart", id]));
  for (const change of obligationChanges) {
    const old = change.before as ObligationOrRight | undefined, next = change.after as ObligationOrRight | undefined;
    updateMedicareBankParts(bankPartClaims, change.key, old, false);
    updateMedicareBankParts(bankPartClaims, change.key, next, true);
    requireMedicareHistory(next === undefined || !nonmonetary(change.key), "Canonical claim contradicts nonmonetary Medicare coverage");
    requireMedicareHistory(next === undefined || !bankCanonicalPart(change.key), "BANK Part also has a canonical SSA claim");
  }
  for (const { key, after: month } of monthChanges) {
    requireMedicareHistory(month, "Missing Medicare month descriptor");
    validateMedicareMonthEnvelope(month, key);
    bind(medicareRouteMonthCommitmentKey(key, month));
  }
  const projections = new Map<string, {
    readonly ssa: ReadonlyMap<string, MedicareRouteMonthDescriptor["ssa"][number]>;
    readonly bank: ReadonlyMap<string, MedicareRouteMonthDescriptor["bank"][number]>;
  }>();
  const checkActual = (row: MedicareRouteDueRecord, month: MedicareRouteMonthDescriptor) => {
    let events = projections.get(row.monthKey);
    if (!events) {
      events = { ssa: new Map(month.ssa.map(event => [event.paymentClaimId, event])),
        bank: new Map(month.bank.map(event => [event.claimId, event])) };
      projections.set(row.monthKey, events);
    }
    if (row.kind === "ssa") {
      validateMedicareSsaStructure(state, row, events.ssa.get(row.paymentClaimId)!);
      requireMedicareHistory(row.positivePartClaimIds.every(id => !bankPartClaims.has(id)),
        "SSA deduction also has a BANK claim");
    } else if (row.kind === "bank_paid" || row.kind === "bank_unfunded") {
      validateMedicareBankStructure(state, month, row, events.bank.get(row.claimId)!);
      requireMedicareHistory(!medicarePartAbsence(month, row.claimId).some(key => medicareActualContains(state, bankPartClaims, key)),
        "BANK Part also has a canonical SSA claim or identity");
      const claims = bankPartClaims.get(row.claimId);
      requireMedicareHistory(claims?.size === 1 && claims.has(row.physicalClaimId), "BANK Part requires exactly one committed physical claim");
    } else {
      const excluded = row.kind === "zero" ? [row.claimId] : row.excluded.map(entry => medicarePartKey(month, row.personId, entry.part));
      for (const part of excluded) {
        requireMedicareHistory(!events.bank.has(part) && !bankPartClaims.has(part) &&
          !medicarePartAbsence(month, part).some(key => medicareActualContains(state, bankPartClaims, key)),
          "Excluded or zero Medicare Part has a physical obligation or SSA identity");
      }
    }
  };
  for (const { key, after: row } of rowChanges) {
    requireMedicareHistory(row && row.version === medicareDueNamespace && Object.hasOwn(medicareDueFields, row.kind),
      "Invalid Medicare due record version or discriminant");
    validateMedicareFields(row, `version monthKey eventAt kind ${medicareDueFields[row.kind]}${row.kind === "inventory" && row.ssaNonpayment !== undefined ? " ssaNonpayment" : ""}`);
    const month = months.get(row.monthKey);
    requireMedicareHistory(month && typeof row.eventAt === "string" && instant(row.eventAt), "Missing Medicare due month or invalid instant");
    if (row.kind === "inventory") {
      requireMedicareHistory(domainId("person", row.personId) === row.personId && medicareDigest(row.inventoryDigest) &&
        key === medicareRouteInventoryKey(month.reference.query.householdId, row.personId, month.reference.query.period.start) &&
        Array.isArray(row.excluded) && orderedMedicareKeys(row.excluded.map(entry => entry.part)), "Invalid Medicare member inventory");
      for (const entry of row.excluded) {
        validateMedicareFields(entry, "part reason sourceId");
        requireMedicareHistory(medicareParts.includes(entry.part) && medicareToken(entry.reason) && medicareToken(entry.sourceId),
          "Invalid Medicare Part exclusion");
        const part = medicarePartKey(month, row.personId, entry.part);
        claimExclusive("part", part);
        claimExclusive("nonmonetary", part);
      }
      if (row.ssaNonpayment !== undefined) {
        const nonpayment = row.ssaNonpayment;
        validateMedicareFields(nonpayment, nonpayment.coverage === "zero" ? "coverage evidenceDigest paymentClaimId" : "coverage evidenceDigest");
        requireMedicareHistory(["zero", "not_applicable"].includes(nonpayment.coverage) && medicareDigest(nonpayment.evidenceDigest) &&
          (nonpayment.coverage !== "zero" || medicareToken(nonpayment.paymentClaimId!)) &&
          !month.ssa.some(event => event.personId === row.personId), "Invalid independently sourced SSA nonpayment");
        requireMedicareHistory(!Object.values(state.ssaMedicarePayments ?? {}).some(payment =>
          payment.payable.householdId === month.reference.query.householdId && payment.payable.recipientId === row.personId &&
          payment.payable.paymentAt.slice(0, 7) === month.reference.query.period.start.slice(0, 7)), "SSA nonpayment overlaps an actual payment");
      }
    } else if (row.kind === "ssa") {
      requireMedicareHistory(key === row.paymentClaimId && medicareToken(key) && medicareToken(row.paymentKey) &&
        medicareToken(row.transactionId) && Array.isArray(row.positivePartClaimIds) &&
        orderedMedicareKeys(row.positivePartClaimIds), "Invalid Medicare SSA due key or deduction order");
      for (const id of row.positivePartClaimIds) {
        medicarePartIdentity(month, id);
        claimExclusive("part", id);
      }
      claimExclusive("payment", row.paymentKey);
      claimExclusive("transaction", row.transactionId);
    } else {
      requireMedicareHistory(key === row.claimId, "Invalid Medicare Part due key");
      medicarePartIdentity(month, key);
      claimExclusive("part", key);
      if (row.kind === "zero") {
        requireMedicareHistory(medicareDigest(row.evidenceDigest), "Invalid zero Medicare evidence commitment");
        claimExclusive("nonmonetary", key);
      } else {
        claimExclusive("bankCanonicalPart", key);
        claimExclusive("expense", row.expenseId);
        claimExclusive("occurrence", row.occurrenceId);
        claimExclusive("physicalClaim", row.physicalClaimId);
        claimExclusive("transaction", row.kind === "bank_paid" ? row.recognitionTransactionId : row.recognition.id);
        if (row.kind === "bank_paid") claimExclusive("transaction", row.settlementTransactionId);
      }
    }
    checkActual(row, month);
    const bindReference = (scope: MedicareDependencyScope, id: string) =>
      bindMedicareDependency(dependencies, row.monthKey, scope, id);
    if (row.kind === "ssa") {
      const payment = state.ssaMedicarePayments?.[row.paymentKey]!;
      bindReference("accounts", payment.bankAccountId);
      bindReference("ssaMedicarePayments", row.paymentKey);
      bindReference("d2PostedTransactions", row.transactionId);
      bindReference("postedTransactionIds", row.transactionId);
      for (const claim of paymentClaims(payment)) {
        bindReference("obligations", claim.id);
        bindReference("recognitionIds", claim.originatingRecognitionId);
      }
      for (const id of [payment.rightSettlementId, ...payment.requests.map(r => r.draft.id)]) bindReference("settlementIds", id);
      for (const id of paymentConsumptionKeys(payment, payment.version)) bindReference("externalIdempotencyKeys", id);
      for (const id of row.positivePartClaimIds) bindReference("bankPart", id);
    } else if (row.kind === "bank_paid" || row.kind === "bank_unfunded") {
      const event = projections.get(row.monthKey)!.bank.get(row.claimId)!;
      const claim = state.obligations[row.physicalClaimId]!;
      bindReference("bankPart", row.claimId);
      bindReference("accounts", event.bankAccountId);
      bindReference("liabilities", claim.balanceEntityId!);
      bindReference("obligations", row.physicalClaimId);
      bindReference("recognitionIds", claim.originatingRecognitionId);
      bindReference("generatedOccurrenceKeys", row.occurrenceId);
      const recognition = row.kind === "bank_paid" ? row.recognitionTransactionId : row.recognition.id;
      bindReference("postedTransactionIds", recognition);
      bindReference("d2PostedTransactions", recognition);
      const settlement = settlementId(`settlement:${row.physicalClaimId}`);
      const tx = accountingTransactionId(`tx:${settlement}`);
      bindReference("postedTransactionIds", tx);
      bindReference("d2PostedTransactions", tx);
      bindReference("settlementIds", settlement);
      for (const [scope, id] of medicarePartAbsence(month, row.claimId)) bindReference(scope, id);
      if (row.kind === "bank_paid") {
        bindReference("externalIdempotencyKeys", d2PostingKey(state.d2PostedTransactions![row.settlementTransactionId]!));
      }
    } else {
      const parts = row.kind === "zero" ? [row.claimId] : row.excluded.map(entry => medicarePartKey(month, row.personId, entry.part));
      for (const part of parts) {
        bindReference("bankPart", part);
        for (const [scope, id] of medicarePartAbsence(month, part)) bindReference(scope, id);
      }
    }
    bind(medicareRouteDueCommitmentKey(key, row));
    const monthRows = byMonth.get(row.monthKey)?.fork() ?? new PersistentStringIndex<MedicareRouteDueRecord>();
    monthRows.set(key, row);
    byMonth.set(row.monthKey, monthRows);
  }
  for (const { key } of monthChanges) requireMedicareHistory(byMonth.has(key), "Empty admitted Medicare month");
  for (const change of identitiesChanged)
    requireMedicareHistory(change.after !== undefined && commitments.has(change.key), "Orphaned or removed Medicare archive identity");
  if (prior !== undefined) {
    for (const change of identities.changesSince(prior.identities).changes) {
      if (change.after !== undefined) continue;
      requireMedicareHistory(!dependencies.has(JSON.stringify(["externalIdempotencyKeys", change.key])),
        "Missing committed Medicare posting or payment identity");
    }
  }
  if (prior !== undefined && mutableReferences) {
    for (const [, row] of rows.entries()) checkActual(row, months.get(row.monthKey)!);
  } else if (prior !== undefined) {
    for (const key of medicareAffectedMonths(prior, { references, identityReferences, bankPartClaims })) {
      for (const [, row] of byMonth.get(key)!.entries()) checkActual(row, months.get(key)!);
    }
  }
  const structure = { months, rows, byMonth, identities, commitments, unique, bankPartClaims, dependencies, references, identityReferences };
  // Only private immutable row roots can carry validation ancestry.
  if (!mutableReferences && fields.every(field => medicareHistoryMaps.has(field!.value))) medicareStructures.set(state, structure);
  return structure;
}

export function validateMedicareRouteHistoryStructure(state: AuthoritativeState): void {
  medicareHistoryStructure(state);
}

function qualifyMedicareHistoryMonth(descriptor: MedicareRouteMonthDescriptor, observation?: D2SettlementSourceContext) {
  const authority = medicareRouteHistoryAuthority ?? medicareHistoryInvalid("Independent Medicare route history owner unavailable");
  const clocks = observation === undefined ? undefined : { asOf: observation.asOf, dataCutoff: observation.dataCutoff };
  const qualified = authority.qualify(descriptor, clocks);
  const expected = new Map(qualified.expected.map(row => [row.key, row]));
  requireMedicareHistory(expected.size === qualified.expected.length, "Duplicate independently sourced Medicare due identity");
  return { expected, verify: qualified.verify, expenseLineage: qualified.expenseLineage };
}

// This census belongs to one synchronous validation boundary, with fixed
// observation clocks. Callers retain only immutable structural facts.
function medicareMonthObservation(context?: D2SettlementSourceContext) {
  const observation = context === undefined ? undefined : Object.freeze({ asOf: context.asOf, dataCutoff: context.dataCutoff });
  const qualified = new Map<string, { descriptor: MedicareRouteMonthDescriptor; result: ReturnType<typeof qualifyMedicareHistoryMonth> }>();
  type BankObservation = { transaction: AccountingTransaction; evidence: HouseholdDomainPostingEvidence; requalify: () => void };
  const bank = { expected: new Map<string, BankObservation>(), posted: new Map<string, BankObservation>() };
  const bankEvidence = new WeakMap<ExpectedMedicareBank, HouseholdDomainPostingEvidence>();
  const ssaEvidence = new WeakMap<ExpectedMedicareSsa, WeakMap<Money, ReturnType<typeof expectedMixedSsaReceipt>>>();
  const matchedReceipts = new WeakMap<SsaMedicarePaymentRecord, ReturnType<typeof expectedMixedSsaReceipt>>();
  const dueDependencies = new WeakMap<MedicareRouteDueExpectation, readonly MedicareDependency[]>();
  return {
    observation,
    qualify(descriptor: MedicareRouteMonthDescriptor) {
      const prior = qualified.get(descriptor.monthKey);
      if (prior !== undefined) {
        requireMedicareHistory(prior.descriptor === descriptor || samePaymentValue(prior.descriptor, descriptor),
          "Configured Medicare month conflicts with retained history");
        return prior.result.expected;
      }
      const result = qualifyMedicareHistoryMonth(descriptor, observation);
      qualified.set(descriptor.monthKey, { descriptor, result });
      return result.expected;
    },
    bankEvidence(expected: ExpectedMedicareBank) {
      const prior = bankEvidence.get(expected);
      if (prior !== undefined) return prior;
      const evidence = freezePayment(mixedBankEvidence(expected));
      bankEvidence.set(expected, evidence);
      return evidence;
    },
    ssaEvidence(month: MedicareRouteMonthDescriptor, expected: ExpectedMedicareSsa, bankCashBefore: Money) {
      let byOpening = ssaEvidence.get(expected);
      if (byOpening === undefined) {
        byOpening = new WeakMap();
        ssaEvidence.set(expected, byOpening);
      }
      const prior = byOpening.get(bankCashBefore);
      if (prior !== undefined) return prior;
      const evidence = expectedMixedSsaReceipt(month, expected, bankCashBefore);
      byOpening.set(bankCashBefore, evidence);
      return evidence;
    },
    matchesSsaReceipt(receipt: SsaMedicarePaymentRecord, original: ReturnType<typeof expectedMixedSsaReceipt>) {
      if (matchedReceipts.get(receipt) === original) return true;
      if (!samePaymentValue(receipt, original.receipt)) return false;
      if (frozenPaymentValues.has(receipt)) matchedReceipts.set(receipt, original);
      return true;
    },
    ssaConsumption(receipt: SsaMedicarePaymentRecord) {
      return matchedReceipts.get(receipt)?.consumption;
    },
    dependencies(month: MedicareRouteMonthDescriptor, due: MedicareRouteDueExpectation) {
      const prior = dueDependencies.get(due);
      if (prior !== undefined) return prior;
      const keys = medicareSourceActualKeys(month, due);
      dueDependencies.set(due, keys);
      return keys;
    },
    qualifyBank(purpose: "expected" | "posted", transaction: AccountingTransaction, evidence: HouseholdDomainPostingEvidence) {
      const { runId, asOf, dataCutoff } = evidence.context;
      const key = JSON.stringify([runId, transaction.id, asOf, dataCutoff]);
      const entries = bank[purpose];
      const prior = entries.get(key);
      if (prior !== undefined) {
        requireMedicareHistory((prior.transaction === transaction || samePaymentValue(prior.transaction, transaction)) &&
          (prior.evidence === evidence || samePaymentValue(prior.evidence, evidence)),
          "Conflicting mixed Medicare BANK evidence in one observation");
      } else {
        const journal = freezePayment(transaction), binding = freezePayment(evidence);
        const requalify = householdPostingObservation(journal, binding, false, true);
        requalify();
        entries.set(key, { transaction: journal, evidence: binding, requalify });
      }
    },
    verify() {
      try {
        for (const { result } of qualified.values()) result.verify();
        // A paid proof must still qualify after the expected-due rereads.
        for (const entries of [bank.expected, bank.posted])
          for (const { requalify } of entries.values()) requalify();
      } finally {
        qualified.clear();
        bank.expected.clear();
        bank.posted.clear();
      }
    },
    expenseLineage(monthKey: string) { return qualified.get(monthKey)!.result.expenseLineage; },
  };
}

type ExpectedMedicareSsa = Extract<MedicareRouteDueExpectation, { kind: "ssa" }>;
type ExpectedMedicareBank = Extract<MedicareRouteDueExpectation, { kind: "bank" }>;

function mixedBankEvidence({ expense, context, route }: ExpectedMedicareBank): HouseholdDomainPostingEvidence {
  return { version: "household-domain-posting/v2", context, route, originals: [expense.witness],
    paidExpenseBinding: householdPaidExpenseBinding(expense) };
}

function mixedSsaSourceRef(month: MedicareRouteMonthDescriptor, expected: ExpectedMedicareSsa): MixedSsaSourceRef {
  return { mode: mixedSsaSourceMode, monthKey: month.monthKey, monthDigest: month.digest, paymentClaimId: expected.key };
}

function expectedMixedSsaReceipt(month: MedicareRouteMonthDescriptor, expected: ExpectedMedicareSsa, bankCashBefore: Money) {
  const input = { ...expected.payment, bankCashBefore, sourceInputs: mixedSsaSourceRef(month, expected) };
  const id = paymentKey(input.payable);
  const receipt: SsaMedicarePaymentRecord = {
    ...input, version: "ssa-medicare-payment/v4", id, netBank: expected.net,
    transaction: ssaMedicareJournal(input, expected.net,
      input.payable.grossPayable.minus(expected.net).minus(input.payable.taxWithholding.amount)),
    recognitions: paymentRecognitions(input),
  };
  return {
    receipt, consumption: paymentConsumptionKeys(input, receipt.version),
    row: {
      version: medicareDueNamespace, kind: "ssa", monthKey: month.monthKey, eventAt: expected.eventAt,
      paymentClaimId: expected.key, paymentKey: id, transactionId: input.nativeHousehold.transactionId,
      positivePartClaimIds: expected.positivePartClaimIds,
    },
  };
}

function checkMixedSsaReceipt(state: AuthoritativeState, month: MedicareRouteMonthDescriptor, expected: ExpectedMedicareSsa,
  receipt: SsaMedicarePaymentRecord, source: ReturnType<typeof medicareMonthObservation>): void {
  requireMedicareHistory(receipt.bankCashBefore instanceof Money, "Mixed SSA receipt requires its exact opening BANK cash");
  const row = state.medicareRouteDueCoverage?.[expected.key];
  const event = month.ssa.find(item => item.paymentClaimId === expected.key);
  const original = source.ssaEvidence(month, expected, receipt.bankCashBefore);
  const structure = medicareStructures.get(state);
  // These exact immutable rows have already proved their commitments against
  // this identity root. Rehash only when there is no such structural proof.
  const boundCommitments = structure !== undefined && structure.months.get(month.monthKey) === month && structure.rows.get(expected.key) === row &&
    structure.identities.sharesRoot(medicareIdentityIndex(state, "externalIdempotencyKeys"));
  requireMedicareHistory(receipt.version === "ssa-medicare-payment/v4" && event && row?.kind === "ssa" &&
    samePaymentValue(row, original.row) && state.ssaMedicarePayments?.[row.paymentKey] === receipt &&
    source.matchesSsaReceipt(receipt, original) &&
    (boundCommitments || state.identities.externalIdempotencyKeys.includes(medicareRouteMonthCommitmentKey(month.monthKey, month)) &&
      state.identities.externalIdempotencyKeys.includes(medicareRouteDueCommitmentKey(expected.key, row))) &&
    original.consumption.every(id => state.identities.externalIdempotencyKeys.includes(id)),
  "Mixed SSA receipt differs from its source, canonical due row or commitments");
  validateMedicareSsaStructure(state, row, event);
}

function qualifySsaReceiptSources(state: AuthoritativeState, receipt: SsaMedicarePaymentRecord,
  observation?: D2SettlementSourceContext, sharedObservation?: ReturnType<typeof medicareMonthObservation>): boolean {
  const ref = receipt.sourceInputs;
  if (receipt.version !== "ssa-medicare-payment/v4" && !isMixedSsaSource(ref)) {
    if (stagingNativeSsaReceipt.get(state) !== receipt) validatePaymentSources(receipt, observation);
    return isNativeSsaMedicareOriginalInput(ref);
  }
  requireMedicareHistory(receipt.version === "ssa-medicare-payment/v4" && isMixedSsaSource(ref), "Invalid mixed SSA receipt version");
  validateRawMedicareValue(ref);
  validateMedicareFields(ref, "mode monthKey monthDigest paymentClaimId");
  requireMedicareHistory(medicareToken(ref.monthKey) && medicareDigest(ref.monthDigest) && medicareToken(ref.paymentClaimId),
    "Invalid mixed SSA source reference");
  const month = state.medicareRouteMonths?.[ref.monthKey];
  const row = state.medicareRouteDueCoverage?.[ref.paymentClaimId];
  requireMedicareHistory(month && row?.kind === "ssa", "Mixed SSA requires its retained month and canonical due row");
  const structure = medicareStructures.get(state);
  if (structure === undefined || structure.months.get(ref.monthKey) !== month || structure.rows.get(ref.paymentClaimId) !== row) {
    validateRawMedicareValue(month);
    validateRawMedicareValue(row);
    validateMedicareMonthEnvelope(month, ref.monthKey);
  }
  const source = sharedObservation ?? medicareMonthObservation(observation);
  const expected = source.qualify(month).get(ref.paymentClaimId);
  requireMedicareHistory(expected && !("record" in expected) && expected.kind === "ssa", "No independently sourced mixed SSA event");
  checkMixedSsaReceipt(state, month, expected, receipt, source);
  if (sharedObservation === undefined) source.verify();
  return true;
}

function checkMedicareDueExpectation(state: AuthoritativeState, descriptor: MedicareRouteMonthDescriptor,
  row: MedicareRouteDueRecord, expected: MedicareRouteDueExpectation, source: ReturnType<typeof medicareMonthObservation>): void {
  if ("record" in expected) {
    requireMedicareHistory(samePaymentValue(row, expected.record), "Nonmonetary Medicare coverage differs from its original");
    return;
  }
  requireMedicareHistory(row.eventAt === expected.eventAt, "Medicare due date differs from the source-owned event");
  if (expected.kind === "ssa") {
    requireMedicareHistory(row.kind === "ssa", "Native SSA due coverage requires the canonical installment");
    const { payable, right, requests, bankAccountId, rightSettlementId, nativeHousehold } = expected.payment;
    const payment = state.ssaMedicarePayments?.[row.paymentKey];
    if (payment?.version === "ssa-medicare-payment/v4") return checkMixedSsaReceipt(state, descriptor, expected, payment, source);
    requireMedicareHistory(payment && paymentKey(payable) === row.paymentKey && row.transactionId === nativeHousehold.transactionId &&
      samePaymentValue(row.positivePartClaimIds, expected.positivePartClaimIds) &&
      samePaymentValue(payment.payable, payable) && samePaymentValue(payment.right, right) &&
      samePaymentValue(payment.requests, requests) && payment.bankAccountId === bankAccountId &&
      payment.rightSettlementId === rightSettlementId && samePaymentValue(payment.nativeHousehold, nativeHousehold) &&
      payment.netBank.equals(expected.net), "Committed SSA installment differs from the independent native originals");
    return;
  }
  requireMedicareHistory(row.kind === "bank_paid" || row.kind === "bank_unfunded", "Positive BANK Part requires actual BANK coverage");
  const { expense, context, route, payableId, amount } = expected;
  requireMedicareHistory(row.expenseId === expense.expenseId && row.occurrenceId === expense.occurrenceId &&
    row.physicalClaimId === expense.claimId, "BANK coverage differs from the source-owned physical expense");
  checkBankDueState(state, row, context, route, payableId, amount, expense.recognition);
  const evidence = source.bankEvidence(expected);
  const { observation } = source;
  const later = observation && (observation.asOf !== context.asOf || observation.dataCutoff !== context.dataCutoff)
    ? observation : undefined;
  if (row.kind === "bank_unfunded") {
    requireMedicareHistory(samePaymentValue(row.recognition, expense.recognition),
      "Unfunded BANK recognition differs from the independent expense original");
  } else {
    const proof = state.d2PostedTransactions?.[row.settlementTransactionId];
    requireMedicareHistory(proof?.registration.kind === "household_domain" &&
      samePaymentValue(proof.transaction, expense.settlement) &&
      samePaymentValue(proof.registration.evidence, evidence),
    "Paid BANK journal and v2 binding differ from the independent expense original");
    qualifyMedicareBankPosting(proof.transaction, proof.registration.evidence, source);
    if (later) qualifyMedicareBankPosting(proof.transaction, { ...proof.registration.evidence,
      context: { ...proof.registration.evidence.context, ...later } }, source);
  }
  // The paid-expense port is a separate authority even when there is no proof
  // to requalify. Its expected full journal never becomes a posting here.
  source.qualifyBank("expected", expense.settlement, evidence);
  if (later) source.qualifyBank("expected", expense.settlement, { ...evidence, context: { ...context, ...later } });
}

function qualifyMedicareBankPosting(transaction: AccountingTransaction, evidence: HouseholdDomainPostingEvidence,
  source?: ReturnType<typeof medicareMonthObservation>): HouseholdPayrollHealthEvidence | undefined {
  if (source && evidence.version === "household-domain-posting/v2" && evidence.originals[0]?.original.family === "medicare") {
    source.qualifyBank("posted", transaction, evidence);
    return undefined; // A paid Medicare expense has one economic family and no payroll evidence.
  }
  return qualifyHouseholdPosting(transaction, evidence);
}

function medicareSourceActualKeys(month: MedicareRouteMonthDescriptor, due: MedicareRouteDueExpectation): readonly MedicareDependency[] {
  if ("record" in due) {
    const row = due.record;
    const parts = row.kind === "zero" ? [row.claimId] : row.excluded.map(entry => medicarePartKey(month, row.personId, entry.part));
    return parts.flatMap((part): MedicareDependency[] => [["bankPart", part], ...medicarePartAbsence(month, part)]);
  }
  if (due.kind === "ssa") {
    const { payable, nativeHousehold, rightSettlementId, requests } = due.payment;
    return [
      ["ssaMedicarePayments", paymentKey(payable)],
      ["postedTransactionIds", nativeHousehold.transactionId],
      ["d2PostedTransactions", nativeHousehold.transactionId],
      ["settlementIds", rightSettlementId],
      ...paymentClaims(due.payment).flatMap((claim): MedicareDependency[] => [
        ["obligations", claim.id], ["recognitionIds", claim.originatingRecognitionId],
      ]),
      ...requests.map((request): MedicareDependency => ["settlementIds", request.draft.id]),
      ...paymentEventConsumptionKeys(due.payment).map((key): MedicareDependency => ["externalIdempotencyKeys", key]),
      ...due.positivePartClaimIds.map((part): MedicareDependency => ["bankPart", part]),
    ];
  }
  const { expense, context } = due;
  return [
    ["bankPart", due.key],
    ...medicarePartAbsence(month, due.key),
    ["obligations", expense.claimId],
    ["generatedOccurrenceKeys", expense.occurrenceId],
    ["recognitionIds", recognitionId(`recognition:expense:${expense.expenseId}:${context.eventAt}`)],
    ["settlementIds", settlementId(context.eventId)],
    ["postedTransactionIds", expense.recognition.id],
    ["postedTransactionIds", expense.settlement.id],
    ["d2PostedTransactions", expense.recognition.id],
    ["d2PostedTransactions", expense.settlement.id],
  ];
}

function checkMedicareMonthActuals(state: AuthoritativeState, descriptor: MedicareRouteMonthDescriptor,
  bankPartClaims: MedicareHistoryStructure["bankPartClaims"], rows: PersistentStringIndex<MedicareRouteDueRecord> | undefined,
  source: ReturnType<typeof medicareMonthObservation>, dependencies?: MedicareDependencies): void {
  const expected = source.qualify(descriptor);
  for (const [id] of rows?.entries() ?? []) requireMedicareHistory(expected.has(id), "Unexpected Medicare due identity");
  for (const [id, due] of expected) {
    const row = rows?.get(id);
    if (dependencies !== undefined || "record" in due || row === undefined) {
      const keys = source.dependencies(descriptor, due);
      if (dependencies !== undefined) {
        for (const [scope, key] of keys) bindMedicareDependency(dependencies, descriptor.monthKey, scope, key);
      }
      if ("record" in due || row === undefined) requireMedicareHistory(!keys.some(key => medicareActualContains(state, bankPartClaims, key)),
        "record" in due ? "Excluded or zero Medicare Part has a physical obligation or SSA identity"
          : "Actual Medicare event lacks canonical due coverage");
    }
    if (row !== undefined) checkMedicareDueExpectation(state, descriptor, row, due, source);
  }
}

function checkMedicareRouteMonths(state: AuthoritativeState, structure: MedicareHistoryStructure,
  months: Iterable<string>, source: ReturnType<typeof medicareMonthObservation>, dependencies?: MedicareDependencies): void {
  for (const key of months) {
    const descriptor = structure.months.get(key)!;
    checkMedicareMonthActuals(state, descriptor, structure.bankPartClaims, structure.byMonth.get(key),
      source, dependencies);
  }
}

function assertExactMedicareClaimHistory(state: AuthoritativeState): void {
  for (const kind of identityKinds) {
    const ids = state.identities[kind];
    requireMedicareHistory(identityArrays.has(ids) || new Set<string>(ids).size === ids.length, "Duplicate Medicare archive actual identity");
  }
  indexedIdentityRegistryMatches(state.identities);
  const recognitions = medicareIdentityIndex(state, "recognitionIds"), settlements = medicareIdentityIndex(state, "settlementIds");
  for (const claim of Object.values(state.obligations)) {
    assertClaimInvariant(claim);
    requireMedicareHistory(recognitions.has(claim.originatingRecognitionId) && claim.settlementIds.every(id => settlements.has(id)),
      "Missing exact recognition or settlement identity in Medicare archive");
  }
}

function indexedIdentityRegistryMatches(registry: AuthoritativeIdentityRegistry): void {
  const indexes = identityIndexes.get(registry);
  requireMedicareHistory(indexes === undefined || identityKinds.every(kind =>
    identityArrays.get(registry[kind])?.sharesRoot(indexes[kind])), "Medicare archive identity roots changed outside the authoritative registry");
}

export function observeMedicareRouteHistory(state: AuthoritativeState, context: D2SettlementSourceContext): void {
  const source = medicareMonthObservation(context);
  if (medicareHistoryStructure(state) !== undefined) {
    validateSsaMedicarePayments(state, source);
    validateD2PostingHistory(state, source);
  }
  observeMedicareRouteMonths(state, source);
  source.verify();
}

function observeMedicareRouteMonths(state: AuthoritativeState, source: ReturnType<typeof medicareMonthObservation>) {
  const structure = medicareHistoryStructure(state);
  if (structure === undefined) return;
  checkMedicareRouteMonths(state, structure, Array.from(structure.months.entries(), ([key]) => key), source);
  return structure;
}

function observeMedicareBoundary(state: AuthoritativeState, source: ReturnType<typeof medicareMonthObservation>,
  boundary = medicareBoundaryScopes.get(state)): void {
  const history = observeMedicareRouteMonths(state, source);
  let bankParts = history?.bankPartClaims;
  for (const descriptor of boundary?.descriptors ?? []) {
    if (!history?.months.has(descriptor.monthKey)) {
      bankParts ??= medicareBankParts(state);
      checkMedicareMonthActuals(state, descriptor, bankParts, undefined, source);
    } else source.qualify(descriptor);
  }
  source.verify();
  boundary?.verify(source.observation);
}

interface MedicareRouteHistoryFrontier extends D2SettlementSourceContext {
  readonly runId: string;
  readonly scenarioId: string;
  readonly simulationStart: Instant;
  readonly committedThrough: Instant;
}
export function assertMedicareRouteHistoryFrontier(state: AuthoritativeState, opening: AuthoritativeState,
  configuredDescriptors: readonly MedicareRouteMonthDescriptor[], context: MedicareRouteHistoryFrontier): void {
  const source = medicareMonthObservation({ asOf: context.asOf, dataCutoff: context.dataCutoff });
  checkMedicareRouteHistoryFrontier(state, opening, configuredDescriptors, context, source);
  source.verify();
}

function checkMedicareRouteHistoryFrontier(state: AuthoritativeState, opening: AuthoritativeState,
  configuredDescriptors: readonly MedicareRouteMonthDescriptor[], context: MedicareRouteHistoryFrontier,
  source: ReturnType<typeof medicareMonthObservation>): void {
  const { simulationStart, committedThrough, asOf, dataCutoff, runId, scenarioId } = context;
  requireMedicareHistory(instant(simulationStart) <= instant(committedThrough) && instant(dataCutoff) <= instant(asOf) &&
    domainId("run", runId) === runId && domainId("scenario", scenarioId) === scenarioId, "Invalid Medicare archive frontier");
  assertMedicareRouteHistoryPreserved(opening, state);
  const inherited = medicareHistoryStructure(opening);
  const history = medicareHistoryStructure(state);
  for (const [boundary, structure] of state === opening ? [[opening, inherited] as const] : [[opening, inherited], [state, history]] as const) {
    if (structure === undefined) continue;
    validateSsaMedicarePayments(boundary, source);
    validateD2PostingHistory(boundary, source);
  }
  const configured = new Set<string>(), admitted = new Set<string>();
  for (const [key, descriptor] of inherited?.months.entries() ?? []) {
    checkMedicareMonthActuals(opening, descriptor, inherited!.bankPartClaims, inherited!.byMonth.get(key), source);
    if (state !== opening)
      checkMedicareMonthActuals(state, descriptor, history!.bankPartClaims, history!.byMonth.get(key), source);
    for (const [, row] of inherited!.byMonth.get(key)!.entries()) {
      requireMedicareHistory(row.eventAt < simulationStart, "Inherited Medicare due event crosses simulation start");
    }
  }
  let bankParts = history?.bankPartClaims, openingBankParts = inherited?.bankPartClaims;
  validateRawMedicareValue(configuredDescriptors);
  requireMedicareHistory(Array.isArray(configuredDescriptors), "Expected configured Medicare descriptors");
  for (const descriptor of configuredDescriptors) {
    validateMedicareMonthEnvelope(descriptor);
    const { monthKey: key, reference: { query } } = descriptor;
    requireMedicareHistory(!configured.has(key), "Duplicate or malformed configured Medicare month");
    configured.add(key);
    const existing = history?.months.get(key);
    requireMedicareHistory(existing === undefined || samePaymentValue(existing, descriptor), "Configured Medicare month conflicts with retained history");
    if (instant(`${query.period.start}T00:00:00.000Z`) >= committedThrough ||
        instant(`${query.period.endExclusive}T00:00:00.000Z`) <= simulationStart) continue;
    const expected = source.qualify(descriptor);
    bankParts ??= medicareBankParts(state);
    if (!inherited?.months.has(key)) {
      openingBankParts ??= medicareBankParts(opening);
      checkMedicareMonthActuals(opening, descriptor, openingBankParts, undefined, source);
      if (state !== opening) checkMedicareMonthActuals(state, descriptor, bankParts, history?.byMonth.get(key), source);
    }
    for (const due of expected.values()) {
      const eventAt = "record" in due ? due.record.eventAt : due.eventAt;
      if (eventAt < simulationStart || eventAt >= committedThrough) continue;
      requireMedicareHistory(descriptor.runId === runId && descriptor.scenarioId === scenarioId &&
        query.asOf === asOf && query.dataCutoff === dataCutoff, "New Medicare history has a different run, scenario or clock");
      const row = history?.rows.get(due.key);
      requireMedicareHistory(row?.monthKey === key, "Missing independently sourced due coverage at the committed frontier");
      admitted.add(due.key);
    }
  }
  for (const [id] of history?.rows.entries() ?? [])
    requireMedicareHistory(inherited?.rows.has(id) || admitted.has(id), "Future or unconfigured Medicare due coverage");
}

/** Historical archive rows are qualified against their own publication, with
 * one inventory read per original run rather than one per retained month. */
function checkInheritedMedicareRunScopes(opening: AuthoritativeState, context: RunContext,
  source: ReturnType<typeof medicareMonthObservation>) {
  const history = medicareHistoryStructure(opening);
  const priorBoundary = medicareBoundaryScopes.get(opening);
  priorBoundary?.verify(context);
  const addressKey = ({ runId, monthKey }: MedicareRouteMonthDescriptor) => JSON.stringify([runId, monthKey]);
  const supplied = inheritedMedicareOpeningAddresses(opening);
  const addresses = new Map(supplied.map(descriptor => [addressKey(descriptor), descriptor]));
  requireMedicareHistory(addresses.size === supplied.length, "Duplicate inherited Medicare month address");
  for (const descriptor of priorBoundary?.descriptors ?? []) {
    const key = addressKey(descriptor);
    if (!addresses.has(key)) addresses.set(key, descriptor);
  }
  const used = new Map<string, MedicareRouteMonthDescriptor>();
  const runs = new Map<string, {
    readonly reference: MedicareRouteRunScopeReference;
    readonly selection: MedicareRouteRunSelection;
    readonly months: ReadonlyMap<string, string>;
    readonly verify: VerifyMedicareRunScope;
    readonly verifyFreshness: () => void;
  }>();
  for (const [key, descriptor] of history?.months.entries() ?? []) {
    const { householdId, asOf, dataCutoff } = descriptor.reference.query;
    let run = runs.get(descriptor.runId);
    if (run === undefined) {
      const owner = medicareRouteHistoryAuthority ?? medicareHistoryInvalid("Independent Medicare run scope owner unavailable");
      const original = owner.observeInheritedScope(descriptor, { asOf: context.asOf, dataCutoff: context.dataCutoff });
      run = { ...original, months: new Map(original.selection.months.map(row => [row.monthKey, row.descriptorDigest])) };
      runs.set(descriptor.runId, run);
    }
    const original = run.selection;
    requireMedicareHistory(original.runId !== context.runId && original.scenarioId === descriptor.scenarioId &&
      original.householdId === householdId && original.asOf === asOf && original.dataCutoff === dataCutoff &&
      run.months.get(key) === descriptor.digest, "Inherited Medicare month differs from its own original run scope");
    for (const [, row] of history!.byMonth.get(key)!.entries()) {
      requireMedicareHistory(row.eventAt >= original.simulationStart && row.eventAt < original.simulationEnd &&
        row.eventAt < context.simulationStart, "Inherited Medicare event lies outside its original committed boundary");
      requireMedicareHistory(row.kind !== "ssa" || opening.ssaMedicarePayments?.[row.paymentKey]?.version === "ssa-medicare-payment/v4",
        "Inherited mixed SSA requires the exact versioned payment");
    }
  }
  for (const { selection } of runs.values()) {
    for (const { monthKey, descriptorDigest } of selection.months) {
      const month = civilDate((JSON.parse(monthKey) as [string, string, string])[2]);
      if (instant(`${month}T00:00:00.000Z`) >= context.simulationStart) continue;
      const retained = history!.months.get(monthKey);
      const key = JSON.stringify([selection.runId, monthKey]);
      const descriptor = retained ?? addresses.get(key);
      requireMedicareHistory(descriptor?.runId === selection.runId && descriptor.digest === descriptorDigest &&
        descriptor.scenarioId === selection.scenarioId && descriptor.reference.query.asOf === selection.asOf &&
        descriptor.reference.query.dataCutoff === selection.dataCutoff, "Missing inherited configured Medicare month");
      const expected = source.qualify(descriptor);
      if (retained === undefined) {
        used.set(key, descriptor);
        checkMedicareMonthActuals(opening, descriptor, history!.bankPartClaims, undefined, source);
      }
      for (const due of expected.values()) {
        const at = "record" in due ? due.record.eventAt : due.eventAt;
        if (at >= selection.simulationStart && at < selection.simulationEnd && at < context.simulationStart)
          requireMedicareHistory(history!.rows.get(due.key)?.monthKey === monthKey, "Missing inherited configured Medicare due coverage");
      }
    }
  }
  requireMedicareHistory(supplied.every(descriptor => used.has(addressKey(descriptor))), "Unexpected inherited Medicare month address");
  const dueFreeMonths = Object.freeze([...used.values()]);
  if (dueFreeMonths.length) inheritedMedicareAddresses.set(opening, dueFreeMonths);
  return {
    dueFreeMonths,
    references: Object.freeze([...runs].sort(([left], [right]) => left.localeCompare(right)).map(([, run]) => run.reference)),
    verifyFreshness: (ids: ReadonlySet<string>) => {
      for (const id of ids) runs.get(id)?.verifyFreshness();
    },
    verifyScopes: (observation?: Pick<D2SettlementSourceContext, "asOf" | "dataCutoff">) => {
      for (const run of runs.values()) run.verify(observation);
    },
  };
}

type ConfiguredMedicareDue = { readonly descriptor: MedicareRouteMonthDescriptor; readonly due: MedicareRouteDueExpectation };
const medicareDueAt = ({ due }: ConfiguredMedicareDue) => "record" in due ? due.record.eventAt : due.eventAt;
const qualifiedMedicareFrontiers = new WeakMap<object, RunContext>();
export interface MedicareReplayPrefix {
  readonly isCommitted: (state: AuthoritativeState, at: Instant) => boolean;
}
const qualifiedMedicareReplayPrefixes = new WeakMap<MedicareReplayPrefix, RunContext>();
// Track exact scheduler/restore ancestry without retaining earlier state objects.
const medicareCandidateRoots = new WeakMap<AuthoritativeState, object>();
const retainMedicareCandidateRoot = (from: AuthoritativeState, to: AuthoritativeState): void => {
  const root = medicareCandidateRoots.get(from);
  if (root !== undefined) medicareCandidateRoots.set(to, root);
};
export const isQualifiedHouseholdMedicareFrontier = (frontier: object, context: RunContext): boolean =>
  samePaymentValue(qualifiedMedicareFrontiers.get(frontier), context);
export const isQualifiedMedicareReplayPrefix = (prefix: MedicareReplayPrefix, context: RunContext): boolean =>
  isQualifiedHouseholdMedicareFrontier(prefix, context) || samePaymentValue(qualifiedMedicareReplayPrefixes.get(prefix), context);

interface MedicareWriterAdmission { active: boolean }
const medicareWriterAdmissions = new WeakMap<AuthoritativeState, MedicareWriterAdmission>();
const assertMedicareWriterAdmission = (state: AuthoritativeState): void => {
  if (medicareWriterAdmissions.get(state)?.active !== true) assertMedicareRouteHistoryRuntimeInactive(state);
};

type MedicareExecutionFork = (frontier: NonNullable<ReturnType<typeof indexHouseholdMedicareFrontier>>,
  context: RunContext, state: AuthoritativeState, periodStart: Instant) => { readonly state: AuthoritativeState; readonly revoke: () => void };
const medicareExecutionOwners = new Set<string>();

/** Composition-only port. Schedulers keep the fork function private and
 * revoke it before a result, observer, or checkpoint can see a candidate. */
export function registerMedicareExecutionFork(owner: "household" | "reference",
  install: (fork: MedicareExecutionFork) => void): void {
  requireMedicareHistory((owner === "household" || owner === "reference") && !medicareExecutionOwners.has(owner),
    "Duplicate or unknown Medicare execution owner");
  medicareExecutionOwners.add(owner);
  install((frontier, context, opening, periodStart) => {
    requireMedicareHistory(isQualifiedHouseholdMedicareFrontier(frontier, context), "Invalid Medicare execution frontier");
    frontier.assertCandidate(opening, periodStart);
    // An admitted immutable checkpoint has already validated all its exact
    // roots and has no pending identity normalization. Fork its indexes
    // directly, retaining the full path for ordinary mutable candidates.
    const state = checkpointSnapshots.has(opening) && exactMedicareAdmission(opening) &&
      executionStateIndexes.get(opening)?.validatedSsa?.nativeOriginalsOnly === true
      ? forkIndexedExecutionState(opening) : cloneAuthoritativeState(opening);
    const admission: MedicareWriterAdmission = { active: true };
    medicareWriterAdmissions.set(state, admission);
    return Object.freeze({ state, revoke: () => { admission.active = false; } });
  });
}

/** Prepare the indexed expected frontier once from the original run and month
 * owners. The returned reads confer no authority to mutate any state. */
export function indexHouseholdMedicareFrontier(context: RunContext, opening: AuthoritativeState,
  participants: readonly { readonly portableCodec?: string; readonly economicInputs: unknown }[], householdId?: string) {
  return buildHouseholdMedicareFrontier(context, opening, participants, householdId);
}

function buildHouseholdMedicareFrontier(context: RunContext, opening: AuthoritativeState,
  participants: readonly { readonly portableCodec?: string; readonly economicInputs: unknown }[], householdId?: string,
  archive?: { terminalOnly: boolean; observation?: ReturnType<typeof medicareMonthObservation>; verifyScopes?: VerifyMedicareRunScope }) {
  context = Object.freeze({ ...context, versions: Object.freeze({ ...context.versions }) });
  const scope = qualifyHouseholdMedicareRunScope(context, participants, householdId);
  if (!scope.configuration) {
    assertMedicareRouteHistoryRuntimeInactive(opening);
    return undefined;
  }
  const descriptors = scope.configuration.descriptors;
  const source = archive?.observation ?? medicareMonthObservation({ asOf: context.asOf, dataCutoff: context.dataCutoff });
  checkMedicareRouteHistoryFrontier(opening, opening, descriptors, { ...context, committedThrough: context.simulationStart }, source);
  const inherited = checkInheritedMedicareRunScopes(opening, context, source);
  const verifyInheritedScopes = inherited.verifyScopes;
  const verifyOriginalScope = scope.verify;
  const verifyScopes: VerifyMedicareRunScope = observation => {
    verifyInheritedScopes(observation);
    verifyOriginalScope(observation);
  };
  if (archive) archive.verifyScopes = verifyScopes;
  const boundaryScope = Object.freeze({ descriptors: inherited.dueFreeMonths.length === 0 ? descriptors
    : Object.freeze([...inherited.dueFreeMonths, ...descriptors]), verify: verifyScopes });
  const openingHistory = medicareHistoryStructure(opening);
  const openingParts = openingHistory?.bankPartClaims ?? medicareBankParts(opening);
  const expenseLineage = new Map<string, readonly string[]>();
  const scheduledDue: ConfiguredMedicareDue[] = [];
  const dueIndex = new Map<string, ConfiguredMedicareDue>();
  const monthsByKey = new Map(descriptors.map(descriptor => [descriptor.monthKey, descriptor]));
  const dependencies = new PersistentStringIndex<PersistentStringIndex<string>>();
  for (const descriptor of inherited.dueFreeMonths) {
    monthsByKey.set(descriptor.monthKey, descriptor);
    checkMedicareMonthActuals(opening, descriptor, openingParts, undefined, source, dependencies);
  }
  const physical = new Set<string>();
  const unique = (kind: string, id: string) => {
    const key = JSON.stringify([kind, id]);
    requireMedicareHistory(!physical.has(key), "Duplicate configured Medicare source or physical identity");
    physical.add(key);
  };
  // A terminal-only archive checks the exact prefix directly below. The
  // independent execution still builds the complete schedule, and outward
  // release still observes every configured month, including future months.
  for (const descriptor of archive?.terminalOnly ? [] : descriptors) {
    const expected = source.qualify(descriptor);
    expenseLineage.set(descriptor.monthKey, source.expenseLineage(descriptor.monthKey));
    requireMedicareHistory(!openingHistory?.months.has(descriptor.monthKey) &&
      monthsByKey.get(descriptor.monthKey) === descriptor, "Configured Medicare month overlaps inherited coverage");
    checkMedicareMonthActuals(opening, descriptor, openingParts, undefined, source, dependencies);
    for (const due of expected.values()) {
      const entry = Object.freeze({ descriptor, due: freezePayment(due) });
      const at = medicareDueAt(entry);
      requireMedicareHistory(!dueIndex.has(due.key), "Duplicate configured Medicare due identity");
      dueIndex.set(due.key, entry);
      if (!("record" in due)) {
        if (due.kind === "ssa") {
          unique("event", due.payment.nativeHousehold.context.eventId);
          unique("claim", due.payment.right.id);
          for (const part of due.positivePartClaimIds) unique("part", part);
        } else {
          unique("event", due.context.eventId);
          unique("claim", due.expense.claimId);
          unique("part", due.key);
          unique("occurrence", due.expense.occurrenceId);
        }
      }
      if (at < context.simulationStart || at >= context.simulationEnd) continue;
      scheduledDue.push(entry);
    }
  }
  scheduledDue.sort((a, b) => medicareDueAt(a).localeCompare(medicareDueAt(b)) || a.due.key.localeCompare(b.due.key));
  const lowerBound = (at: Instant) => {
    let start = 0, end = scheduledDue.length;
    while (start < end) {
      const middle = start + Math.floor((end - start) / 2);
      if (medicareDueAt(scheduledDue[middle]!) < at) start = middle + 1;
      else end = middle;
    }
    return start;
  };
  const events = (period: Period): readonly ConfiguredMedicareDue[] =>
    Object.freeze(scheduledDue.slice(lowerBound(period.start), lowerBound(period.end)));
  const checkPrefix = (state: AuthoritativeState, committedThrough: Instant, current: ReturnType<typeof medicareMonthObservation>) => {
    requireMedicareHistory(committedThrough >= context.simulationStart && committedThrough <= context.simulationEnd,
      "Medicare frontier lies outside the original simulation horizon");
    checkMedicareRouteHistoryFrontier(state, opening, descriptors, { ...context, committedThrough }, current);
    // Older archive-only state may pair a coverage row with a native v3 SSA
    // receipt. That legacy compatibility cannot satisfy configured mixed mode.
    for (const row of Object.values(state.medicareRouteDueCoverage ?? {}))
      requireMedicareHistory(row.kind !== "ssa" || state.ssaMedicarePayments?.[row.paymentKey]?.version === "ssa-medicare-payment/v4",
        "Configured mixed SSA requires the exact versioned payment");
  };
  const freshObservation = () => medicareMonthObservation({ asOf: context.asOf, dataCutoff: context.dataCutoff });
  const assertPrefix = (state: AuthoritativeState, committedThrough: Instant) => {
    const current = freshObservation();
    checkPrefix(state, committedThrough, current);
    current.verify();
  };
  type FrontierReferences = Pick<MedicareHistoryStructure, "references" | "identityReferences" | "bankPartClaims" | "dependencies">;
  const references = (state: AuthoritativeState, structure: MedicareHistoryStructure | undefined,
    prior?: FrontierReferences): FrontierReferences => {
    if (structure !== undefined) return structure;
    const refs = medicareReferenceKeys.map(key => checkpointIndex(state, key));
    const bankPartClaims = prior?.bankPartClaims.fork() ?? medicareBankParts(state);
    if (prior) for (const change of refs[2]!.changesSince(prior.references[2]!).changes) {
      updateMedicareBankParts(bankPartClaims, change.key, change.before as ObligationOrRight | undefined, false);
      updateMedicareBankParts(bankPartClaims, change.key, change.after as ObligationOrRight | undefined, true);
    }
    return { references: refs, identityReferences: identityKinds.map(kind => medicareIdentityIndex(state, kind)),
      bankPartClaims, dependencies: new PersistentStringIndex<PersistentStringIndex<string>>() };
  };
  const committed = new WeakMap<AuthoritativeState, {
    readonly at: Instant;
    readonly history: MedicareHistoryStructure | undefined;
    readonly roots: ReturnType<typeof references>;
  }>();
  const candidateRoots = new WeakMap<object, Instant>();
  const registerCandidateRoot = (state: AuthoritativeState, at: Instant) => {
    const root = Object.freeze({});
    medicareCandidateRoots.set(state, root);
    candidateRoots.set(root, at);
  };
  const assertCandidate = (state: AuthoritativeState, at: Instant) => {
    const root = medicareCandidateRoots.get(state);
    requireMedicareHistory((root !== undefined && candidateRoots.get(root) === at) || committed.get(state)?.at === at,
      "Medicare candidate is outside its admitted period ancestry");
  };
  const register = (state: AuthoritativeState, at: Instant) => {
    const history = medicareHistoryStructure(state);
    committed.set(state, { at, history, roots: references(state, history) });
    if (archive === undefined) registerCandidateRoot(state, at);
  };
  if (archive === undefined) source.verify();
  verifyInheritedScopes();
  scope.verifyFreshness();
  register(opening, context.simulationStart);
  const observeOpening = () => { medicareBoundaryScopes.set(opening, boundaryScope); };
  const admitPrefix = (state: AuthoritativeState, at: Instant, current = freshObservation()) => {
    checkPrefix(state, at, current);
    if (current !== archive?.observation) current.verify();
    scope.verifyFreshness();
    register(state, at);
    medicareBoundaryScopes.set(state, boundaryScope);
  };
  const advance = (before: AuthoritativeState, after: AuthoritativeState, period: Period, current = freshObservation()) => {
    const prior = committed.get(before);
    requireMedicareHistory(prior?.at === period.start && period.end > period.start && period.end <= context.simulationEnd,
      "Medicare period does not advance an admitted frontier");
    assertMedicareRouteHistoryPreserved(before, after);
    const closing = medicareHistoryStructure(after);
    const roots = references(after, closing, prior.roots);
    requireMedicareHistory(closing === undefined || before !== after, "Medicare commit requires an isolated candidate");
    const due = events(period);
    const covered = new Set(due.map(item => item.due.key));
    const changes = closing?.rows.changesSince(prior.history?.rows ?? new PersistentStringIndex()).changes ?? [];
    requireMedicareHistory(changes.length === due.length && changes.every(change =>
      change.before === undefined && change.after && covered.has(change.key) &&
      change.after.monthKey === dueIndex.get(change.key)?.descriptor.monthKey &&
      (change.after.kind !== "ssa" || after.ssaMedicarePayments?.[change.after.paymentKey]?.version === "ssa-medicare-payment/v4")),
    "Incomplete, unexpected or future Medicare due coverage at the period frontier");
    const affected = medicareAffectedMonths(prior.roots, roots, dependencies);
    for (const entry of due) affected.add(entry.descriptor.monthKey);
    const affectedInherited = new Set<string>();
    const verifiedDependencies = (exactMedicareAdmission(after) ?? exactMedicareAdmission(before))?.dependencies.fork() ??
      new PersistentStringIndex<PersistentStringIndex<string>>();
    for (const key of affected) {
      const descriptor = monthsByKey.get(key) ?? closing?.months.get(key);
      requireMedicareHistory(descriptor && (!closing?.months.has(key) || samePaymentValue(descriptor, closing.months.get(key))),
        "Committed Medicare month differs from the configured original");
      checkMedicareMonthActuals(after, descriptor, roots.bankPartClaims, closing?.byMonth.get(key), current, verifiedDependencies);
      if (descriptor.runId !== context.runId) affectedInherited.add(descriptor.runId);
    }
    if (current !== archive?.observation) current.verify();
    inherited.verifyFreshness(affectedInherited);
    scope.verifyFreshness();
    if (closing) medicareAdmissions.set(after, { structure: closing, dependencies: verifiedDependencies });
    committed.set(after, { at: period.end, history: closing, roots });
    if (archive === undefined) registerCandidateRoot(after, period.end);
    medicareBoundaryScopes.set(after, boundaryScope);
  };
  const frontier = Object.freeze({ descriptors, events, assertCandidate, assertPrefix, observeOpening,
    admitPrefix: (state: AuthoritativeState, at: Instant) => admitPrefix(state, at),
    resumePrefix(state: AuthoritativeState, at: Instant) {
      // Preparation and fingerprinting may run callbacks. Use a fresh census
      // here and admit the candidate ancestry only after the actual archive,
      // independently observed paid proofs and run scopes have passed.
      const current = freshObservation();
      checkPrefix(state, at, current);
      observeAuthoritativeSourceHistoryWith(state, context, current, boundaryScope);
      register(state, at);
      medicareBoundaryScopes.set(state, boundaryScope);
    },
    advance: (before: AuthoritativeState, after: AuthoritativeState, period: Period) => advance(before, after, period),
    restoreCheckpointDelta(before: AuthoritativeState, input: AuthoritativeCheckpointDelta, period: Period,
      observe?: (visited: number, changed: number) => void) {
      requireMedicareHistory(committed.get(before)?.at === period.start, "Checkpoint delta requires its exact admitted predecessor");
      const current = archive?.observation ?? freshObservation();
      const state = restoreCheckpointDelta(before, input, observe, current);
      if (archive?.terminalOnly || period.start === period.end) admitPrefix(state, period.end, current);
      else advance(before, state, period, current);
      return state;
    },
    verifyScope: scope.verify,
    inheritedScopeReferences: inherited.references,
    expenseLineage: (monthKey: string) => expenseLineage.get(monthKey)!,
    configuredEvents: Object.freeze([...dueIndex.values()]),
    isCommitted: (state: AuthoritativeState, at: Instant) => committed.get(state)?.at === at,
  });
  if (archive === undefined) qualifiedMedicareFrontiers.set(frontier, context);
  return frontier;
}

/** Cold mixed archives share a month census only within synchronous delta
 * admission. Return the sealed roots and their read-only prefix binding. */
export function restoreHouseholdMedicareArchive(context: RunContext, opening: AuthoritativeState,
  participants: readonly { readonly portableCodec?: string; readonly economicInputs: unknown }[], householdId: string | undefined,
  deltas: readonly { readonly at: Instant; readonly delta: AuthoritativeCheckpointDelta }[]) {
  const source = medicareMonthObservation(context);
  const archive: { terminalOnly: boolean; observation?: typeof source; verifyScopes?: VerifyMedicareRunScope } = {
    terminalOnly: deltas.length === 1, observation: source,
  };
  const frontier = buildHouseholdMedicareFrontier(context, opening, participants, householdId, archive);
  requireMedicareHistory(frontier, "Mixed Medicare archive requires its independently qualified frontier");
  let before = opening, start = context.simulationStart, visited = 0, changed = 0;
  const states = deltas.map(({ at: end, delta }) => {
    const state = frontier.restoreCheckpointDelta(before, delta, { start, end }, (nodes, rows) => {
      visited += nodes;
      changed += rows;
    });
    before = state;
    start = end;
    return state;
  });
  source.verify();
  archive.verifyScopes!();
  delete archive.observation;
  delete archive.verifyScopes;
  const prefix = Object.freeze({ isCommitted: frontier.isCommitted });
  qualifiedMedicareReplayPrefixes.set(prefix, Object.freeze({ ...context, versions: Object.freeze({ ...context.versions }) }));
  return { states, prefix, visited, changed };
}
export const assertSsaMedicarePaymentHistoryPreserved = (before: AuthoritativeState, after: AuthoritativeState): void => {
  for (const c of checkpointIndex(after, "ssaMedicarePayments").changesSince(checkpointIndex(before, "ssaMedicarePayments")).changes)
    if (c.before !== undefined && (c.after === undefined || paymentValue(c.before) !== paymentValue(c.after))) paymentInvalid("Committed SSA/Medicare payment history changed");
};
/** Same V3 wire shape, derived from shared roots instead of encoding every
 * earlier receipt to discover that it is unchanged. */
export const authoritativeCheckpointDelta = (state: AuthoritativeState, before: AuthoritativeState,
  equal: (a: unknown, b: unknown) => boolean, observe?: (visited: number, changed: number) => void): AuthoritativeCheckpointDelta => {
  assertMedicareRouteHistoryPreserved(before, state);
  assertFsaRestrictedPrefix(before, state);
  if (medicareHistoryKeys.some(key => key in state)) validateMedicareRouteHistoryStructure(state);
  const records = Object.fromEntries(checkpointRecordKeys.filter(key =>
    key !== "fsaRestrictedEvents" && !isMedicareHistoryKey(key) || state[key] !== undefined || before[key] !== undefined).map(key => {
    const delta = checkpointIndex(state, key).changesSince(checkpointIndex(before, key));
    const changes = delta.changes.filter(c => c.before === undefined || c.after === undefined || !equal(c.before, c.after));
    observe?.(delta.visitedNodes, changes.length);
    return [key, { present: state[key] !== undefined, set: Object.fromEntries(changes.flatMap(c => c.after === undefined ? [] : [[c.key, c.after]])),
      remove: changes.flatMap(c => c.after === undefined ? [c.key] : []) }];
  }));
  const identities = Object.fromEntries(identityKinds.map(kind => {
    const next = identityIndexes.get(state.identities)?.[kind] ?? new PersistentStringIndex(state.identities[kind].map(id => [id, id] as const));
    const prior = identityIndexes.get(before.identities)?.[kind] ?? new PersistentStringIndex(before.identities[kind].map(id => [id, id] as const));
    const delta = next.changesSince(prior);
    observe?.(delta.visitedNodes, delta.changes.length);
    return [kind, { add: delta.changes.flatMap(c => c.after === undefined ? [] : [c.key]), remove: delta.changes.flatMap(c => c.after === undefined ? [c.key] : []) }];
  }));
  return { records, identities };
};
/** Provenance of immutable, structurally validated roots, not source authority
 * and not a second history store. Cold imports still requalify their sources. */
const checkpointSnapshots = new WeakSet<AuthoritativeState>();
// Keep only the last immutable record roots on a fork. The snapshot contains
// the actual rows, and this metadata never attests to any publisher.
const checkpointRecordAncestry = new WeakMap<AuthoritativeState, ReadonlyMap<CheckpointRecordKey, PersistentStringIndex<object>>>();
const nativeCheckpointImports = new WeakSet<AuthoritativeState>();
export const isAuthoritativeCheckpointSnapshot = (state: AuthoritativeState): boolean => checkpointSnapshots.has(state);
export const snapshotAuthoritativeCheckpoint = (state: AuthoritativeState, before?: AuthoritativeState,
  observe?: (visited: number, changed: number) => void, observeMaterialization?: () => void): AuthoritativeState =>
  snapshotCheckpoint(state, before, observe, observeMaterialization);

function snapshotCheckpoint(state: AuthoritativeState, before?: AuthoritativeState,
  observe?: (visited: number, changed: number) => void, observeMaterialization?: () => void,
  restored?: { readonly dependencies: MedicareDependencies; readonly source: ReturnType<typeof medicareMonthObservation>;
    readonly deferSourceVerification?: boolean }): AuthoritativeState {
  const original = state;
  if (before !== undefined) assertMedicareRouteHistoryPreserved(before, state);
  if (checkpointSnapshots.has(state)) return state;
  const ids = identityIndexes.get(state.identities);
  const indexed = executionStateIndexes.has(state) && ids !== undefined && identityKinds.every(kind => {
    const exposed = identityArrays.get(state.identities[kind]);
    return exposed !== undefined && exposed.changesSince(ids[kind]).changes.length === 0;
  });
  const hasHistory = medicareHistoryKeys.some(key => key in state);
  if (!indexed || hasHistory && restored === undefined && exactMedicareAdmission(state) === undefined) {
    observeMaterialization?.();
    if (hasHistory) assertExactMedicareClaimHistory(state);
    const exact = createAuthoritativeState(state);
    if (paymentValue(exact) !== paymentValue(state)) throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: checkpoint normalization changed history");
    state = forkIndexedExecutionState(exact);
  }
  // The two private mixed paths seal a freshly validated candidate inside
  // the same synchronous observation. Rebuilding its structural indexes
  // would validate the same roots again. Public snapshots and any fallback
  // materialization still take the full structural validation path.
  if (restored === undefined || !hasHistory) validateAuthoritativeState(state);
  else if (state !== original) validateState(state, undefined, restored.source);
  const history = medicareStructures.get(state);
  const admitted = restored ?? exactMedicareAdmission(state);
  const next = forkIndexedExecutionState(state, undefined, true, restored?.source);
  const priorRoots = checkpointRecordAncestry.get(state);
  const roots = new Map<CheckpointRecordKey, PersistentStringIndex<object>>();
  for (const key of checkpointRecordKeys) {
    if (next[key] === undefined) continue;
    const index = checkpointIndex(next, key);
    const prior = priorRoots?.get(key) ?? (!hasHistory && before !== undefined ? checkpointIndex(before, key) : new PersistentStringIndex<object>());
    const delta = index.changesSince(prior);
    for (const c of delta.changes) if (c.after !== undefined) {
      // Mutable financial views already replace these flat value records on
      // writes. Freezing their backing value preserves the shared tree node.
      // Claims have already passed normalizeExecutionClaim; retain their
      // immutable persistent settlement sequences rather than copying them.
      const value = ["accounts", "positions", "liabilities", "obligations", "contingentPositions"].includes(key) ? Object.freeze(c.after) : freezePayment(c.after);
      if (value !== c.after) index.set(c.key, value);
    }
    if (observe !== undefined) {
      const measured = before === undefined || !hasHistory ? delta : index.changesSince(checkpointIndex(before, key));
      observe(measured.visitedNodes, measured.changes.length);
    }
    if (hasHistory) roots.set(key, index);
    if (isMedicareHistoryKey(key)) continue; // The private fork already has an immutable view.
    const indexed = indexedRecord(index, false);
    const record = new Proxy(indexed.record, { set: () => false, deleteProperty: () => false, defineProperty: () => false,
      preventExtensions: () => false, setPrototypeOf: () => false });
    indexedRecords.set(record, { ...indexed, record });
    Object.assign(next, { [key]: record });
  }
  Object.freeze(next.identities);
  lockMedicareHistoryMaps(next);
  Object.freeze(next);
  if (restored !== undefined && !restored.deferSourceVerification) restored.source.verify();
  if (history !== undefined) {
    requireMedicareHistory(admitted, "Snapshot lacks prior Medicare source admission");
    const admission = { structure: history, dependencies: admitted.dependencies };
    requireMedicareHistory(matchesMedicareAdmission(next, admission), "Snapshot changed source-admitted Medicare archive roots");
    medicareAdmissions.set(next, admission);
  }
  checkpointSnapshots.add(next);
  if (hasHistory) checkpointRecordAncestry.set(next, roots);
  retainMedicareCandidateRoot(original, next);
  return retainMedicareBoundaryScope(original, next);
}

/** Cold-only delta admission. Unlike the posting writer this may accept an
 * imported proof, but it cannot manufacture its commitment IDs or repair it.
 * Persistent forks keep every earlier boundary unchanged. */
export const restoreAuthoritativeCheckpointDelta = (before: AuthoritativeState, input: AuthoritativeCheckpointDelta,
  observe?: (visited: number, changed: number) => void): AuthoritativeState =>
  restoreCheckpointDelta(before, input, observe);

function restoreCheckpointDelta(before: AuthoritativeState, input: AuthoritativeCheckpointDelta,
  observe?: (visited: number, changed: number) => void, sharedObservation?: ReturnType<typeof medicareMonthObservation>): AuthoritativeState {
  const invalid = (): never => { throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: invalid authoritative checkpoint delta"); };
  if (!input || !input.records || !input.identities) return invalid();
  const initialHistory = medicareHistoryStructure(before);
  const initialAdmission = exactMedicareAdmission(before);
  const dependencies = initialAdmission?.dependencies.fork() ?? new PersistentStringIndex<PersistentStringIndex<string>>();
  const source = sharedObservation ?? medicareMonthObservation();
  const coldPrior = initialHistory !== undefined && initialAdmission === undefined;
  if (coldPrior) {
    assertExactMedicareClaimHistory(before);
    validateState(before, undefined, source);
  }
  const state = forkIndexedExecutionState(before, undefined, false, source);
  if (coldPrior) {
    // Compare the complete checkpoint, including identity sequence order,
    // before the delta can hide a normalization of the prior boundary.
    requireMedicareHistory(paymentValue(before) === paymentValue(state), "Checkpoint fork changed prior Medicare actual facts");
    checkMedicareRouteMonths(state, initialHistory, Array.from(initialHistory.months.entries(), ([key]) => key), source, dependencies);
  }
  const affectedMonths = new Set<string>();
  const immutable = new Set<CheckpointRecordKey>(["ssaMedicarePayments", "d2SettlementReceipts", "d2PostedTransactions",
    "retirementDistributionAllocations", "fsaRestrictedEvents", ...medicareHistoryKeys]);
  for (const key of checkpointRecordKeys) {
    if (isMedicareHistoryKey(key) && key in input.records) {
      const field = Object.getOwnPropertyDescriptor(input.records, key);
      if (!field?.enumerable || !Object.hasOwn(field, "value") || !field.value) return invalid();
      const fields = medicareDataEntries(field.value);
      if (fields.length !== 3 || !fields.every(([name]) => ["present", "set", "remove"].includes(name))) return invalid();
      const change = input.records[key]!;
      if (change.present !== true || !Array.isArray(change.remove) || Object.getPrototypeOf(change.remove) !== Array.prototype ||
          Reflect.ownKeys(change.remove).length !== 1 ||
          change.remove.length !== 0) return invalid();
      for (const [id, value] of medicareDataEntries(change.set)) {
        validateRawMedicareValue(value);
        if (checkpointIndex(state, key).has(id)) return invalid();
        affectedMonths.add(key === "medicareRouteMonths" ? id : (value as MedicareRouteDueRecord).monthKey);
      }
    }
    const change = input.records[key];
    if (change === undefined && !["accounts", "positions", "liabilities", "obligations", "contributions", "contingentPositions"].includes(key) && before[key] === undefined) continue;
    if (!change || !Array.isArray(change.remove) || change.remove.some(id => typeof id !== "string") ||
        new Set(change.remove).size !== change.remove.length || !change.set || typeof change.set !== "object" || Array.isArray(change.set) ||
        change.present !== undefined && typeof change.present !== "boolean") return invalid();
    const index = checkpointIndex(state, key);
    for (const id of change.remove) {
      if (!index.has(id) || id in change.set || immutable.has(key)) return invalid();
      index.delete(id);
    }
    const changed: string[] = [];
    for (const [id, value] of Object.entries(change.set)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
      const prior = index.get(id);
      if (prior !== undefined) {
        if (samePaymentValue(prior, value)) continue;
        if (immutable.has(key)) return invalid();
      }
      index.set(id, freezePayment(value)); changed.push(id);
    }
    observe?.(0, changed.length + change.remove.length);
    if (change.present === false) {
      if (["accounts", "positions", "liabilities", "obligations"].includes(key) || index.size !== 0) return invalid();
      Reflect.deleteProperty(state, key); continue;
    }
    // Preserve optional absence exactly, including older V3's omitted bit.
    if (change.present === undefined && state[key] === undefined && Object.keys(change.set).length === 0 && change.remove.length === 0)
      Object.assign(state, { [key]: {} });
    if (["accounts", "positions", "liabilities", "obligations"].includes(key)) {
      const record = state[key] as Record<string, object>;
      for (const id of change.remove) Reflect.deleteProperty(record, id);
      for (const id of changed) {
        record[id] = index.get(id)!;
        if (!samePaymentValue(record[id], change.set[id])) return invalid();
      }
    } else {
      const guard = key === "d2PostedTransactions" ? d2PostingWrite as (key: string, a: object | undefined, b: object | undefined) => void
        : key === "d2SettlementReceipts" ? d2ReceiptWrite as (key: string, a: object | undefined, b: object | undefined) => void
        : key === "retirementDistributionAllocations" ? retirementWrite as (key: string, a: object | undefined, b: object | undefined) => void
        : key === "fsaRestrictedEvents" ? fsaRestrictedWrite as (key: string, a: object | undefined, b: object | undefined) => void : undefined;
      const record = isMedicareHistoryKey(key) ? readOnlyMedicareIndex(index)
        : indexedRecord(index, key === "contingentPositions", guard, freezePayment).record;
      Object.assign(state, { [key]: record });
    }
  }
  const indexes = identityIndexes.get(state.identities)!;
  for (const kind of identityKinds) {
    const change = input.identities[kind];
    if (!change || !Array.isArray(change.add) || !Array.isArray(change.remove) ||
        [...change.add, ...change.remove].some(id => typeof id !== "string") ||
        new Set(change.add).size !== change.add.length || new Set(change.remove).size !== change.remove.length) return invalid();
    const index = indexes[kind];
    for (const id of change.remove) {
      const claims = executionStateIndexes.get(state)!;
      if (!index.has(id) || kind === "recognitionIds" && claims.recognitionClaims.has(id) || kind === "settlementIds" && claims.settlementClaims.has(id)) return invalid();
      index.delete(id);
    }
    for (const id of change.add) { if (index.has(id) || change.remove.includes(id)) return invalid(); index.set(id, id); }
    Object.assign(state.identities, { [kind]: identityArray(index.fork()) });
    observe?.(0, change.add.length + change.remove.length);
  }
  // No identity normalization: every imported claim must carry its exact
  // recognition and settlement inventory before any validation takes place.
  for (const id of Object.keys(input.records.obligations!.set)) {
    const claim = state.obligations[id] ?? invalid();
    assertClaimInvariant(claim);
    if (!state.identities.recognitionIds.includes(claim.originatingRecognitionId) || claim.settlementIds.some(s => !state.identities.settlementIds.includes(s))) return invalid();
  }
  nativeCheckpointImports.add(state);
  try { validateState(state, undefined, state.medicareRouteMonths === undefined ? undefined : source); }
  finally {
    nativeCheckpointImports.delete(state);
  }
  assertMedicareRouteHistoryPreserved(before, state);
  assertFsaRestrictedPrefix(before, state);
  const history = medicareStructures.get(state);
  if (initialHistory && history) {
    for (const key of medicareAffectedMonths(initialHistory, history, dependencies)) affectedMonths.add(key);
  }
  if (history !== undefined) checkMedicareRouteMonths(state, history, affectedMonths, source, dependencies);
  lockMedicareHistoryMaps(state);
  executionStateIndexes.get(state)!.pendingClaimIds.clear();
  executionStateIndexes.get(state)!.pendingSettlementIds.clear();
  return snapshotCheckpoint(state, before, observe, undefined, { dependencies, source, deferSourceVerification: sharedObservation !== undefined });
}
const identityArray = <T extends string>(index: PersistentStringIndex<string>): readonly T[] => {
  const ordinal = (property: PropertyKey): number | undefined => typeof property === "string" && /^(0|[1-9]\d*)$/.test(property)
    ? Number(property) : undefined;
  const array = new Proxy([] as T[], {
    get: (target, property, receiver) => {
      if (property === "length") return index.size;
      if (property === "hasIdentity") return (value: string) => index.has(value);
      if (property === "includes") return (value: string, fromIndex = 0) => {
        if (!index.has(value)) return false;
        if (fromIndex === 0) return true;
        return Array.from(index.entries(), ([key]) => key).includes(value, fromIndex);
      };
      if (property === Symbol.iterator) return function* () { for (const [key] of index.entries()) yield key; };
      const position = ordinal(property);
      return position === undefined ? Reflect.get(target, property, receiver) : index.at(position)?.[0];
    },
    has: (target, property) => {
      const position = ordinal(property);
      return position === undefined ? Reflect.has(target, property) : position < index.size;
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    setPrototypeOf: () => false,
    preventExtensions: () => false,
  });
  identityArrays.set(array, index);
  return array;
};
const indexedIdentityRegistry = (source: AuthoritativeIdentityRegistry): AuthoritativeIdentityRegistry => {
  const prior = identityIndexes.get(source);
  const indexes = {} as Record<keyof AuthoritativeIdentityRegistry, PersistentStringIndex<string>>;
  const registry = {} as AuthoritativeIdentityRegistry;
  for (const kind of identityKinds) {
    const index = prior?.[kind].fork() ?? new PersistentStringIndex<string>(source[kind].map(value => [value, value] as const));
    indexes[kind] = index;
    Object.assign(registry, { [kind]: identityArray(index.fork()) });
  }
  identityIndexes.set(registry, indexes);
  return registry;
};

/** Preserve recognition validation while passing only the duplicate candidate to its history API. */
export const createIndexedRecognitionFact = (draft: RecognitionFactDraft, history: Iterable<string> = []): RecognitionFact => {
  const index = typeof history === "object" && history !== null ? identityArrays.get(history) : undefined;
  return createRecognitionFactWithHistory(draft, index === undefined ? history : index.has(draft.id) ? [draft.id] : []);
};

interface ExecutionStateIndex {
  readonly recognitionClaims: PersistentStringIndex<string>;
  readonly settlementClaims: PersistentStringIndex<string>;
  readonly activeClaims: PersistentStringIndex<PersistentStringIndex<ObligationOrRight>>;
  readonly expenseOutstanding: { amount: Money | undefined };
  readonly pendingClaimIds: Set<string>;
  readonly pendingSettlementIds: Set<import("../semantics/identity.js").SettlementId>;
  readonly historyMeter?: SettlementHistoryMeter;
  validatedResources?: Partial<Record<"accounts" | "positions" | "contributions" | "contingentPositions", PersistentStringIndex<object>>>;
  validatedSsa?: {
    readonly nativeOriginalsOnly: boolean;
    readonly payments: PersistentStringIndex<object>;
    readonly accounts: PersistentStringIndex<object>;
    readonly claims: PersistentStringIndex<object>;
    readonly identities: AuthoritativeIdentityRegistry;
    readonly consumed: PersistentStringIndex<string>;
    readonly transactions: PersistentStringIndex<string>;
    readonly claimIds: PersistentStringIndex<string>;
    readonly settlementIds: PersistentStringIndex<string>;
  };
}
const executionStateIndexes = new WeakMap<AuthoritativeState, ExecutionStateIndex>();

/**
 * A complete, exact delta against one fixed comparison opening state. Callers
 * supply authoritative value equality; no financial hashing or approximation
 * belongs in the state layer. Explicit tags distinguish deletion from setting
 * an authoritative value. Legacy states
 * without shared indexes retain the complete-state comparison representation.
 */
export const authoritativeStateChangesSince = (
  state: AuthoritativeState, before: AuthoritativeState,
  equal: (left: unknown, right: unknown) => boolean,
  visited?: (nodes: number) => void,
): unknown => {
  const fields = ["accounts", "positions", "liabilities", "obligations"] as const;
  const identities = identityIndexes.get(state.identities);
  const priorIdentities = identityIndexes.get(before.identities);
  if (identities === undefined || priorIdentities === undefined ||
      fields.some(field => !indexedRecords.has(state[field]) || !indexedRecords.has(before[field]))) return state;
  const claimValue = (value: unknown, previous: unknown): unknown => {
    if (previous === undefined) return value;
    const claim = value as ObligationOrRight, base = previous as ObligationOrRight;
    let appended = settlementIdentityAppendsSince(claim.settlementIds, base.settlementIds);
    // Independent cold replacements can have an economically identical prefix.
    // Only that compatibility lane scans it; indexed appends prove sharing.
    if (appended === undefined && claim.settlementIds.length >= base.settlementIds.length &&
        base.settlementIds.every((id, index) => claim.settlementIds[index] === id))
      appended = claim.settlementIds.slice(base.settlementIds.length);
    return appended === undefined ? claim : { ...claim, settlementIds: { kind: "opening_prefix", length: base.settlementIds.length, appended } };
  };
  const changes = <T>(index: PersistentStringIndex<T>, prior: PersistentStringIndex<T>, encode: (value: T, previous: T | undefined) => unknown = value => value) => {
    const delta = index.changesSince(prior);
    visited?.(delta.visitedNodes);
    return delta.changes.flatMap<{ key: string; kind: "delete" } | { key: string; kind: "set"; value: unknown }>(change => {
      if (change.after === undefined) return [{ key: change.key, kind: "delete" as const }];
      const value = encode(change.after, change.before);
      if (change.before !== undefined && equal(encode(change.before, change.before), value)) return [];
      return [{ key: change.key, kind: "set" as const, value }];
    });
  };
  return {
    ...Object.fromEntries(fields.map(field => [field, changes(indexedRecords.get(state[field])!.index, indexedRecords.get(before[field])!.index,
      field === "obligations" ? claimValue : value => value)])),
    identities: Object.fromEntries(identityKinds.map(kind => [kind, changes(identities[kind], priorIdentities[kind])])),
    ...(state.d2SettlementReceipts === undefined && before.d2SettlementReceipts === undefined ? {} : {
      d2SettlementReceipts: { present: state.d2SettlementReceipts !== undefined,
        changes: changes(d2ReceiptIndex(state.d2SettlementReceipts), d2ReceiptIndex(before.d2SettlementReceipts)) } }),
    ...(state.d2PostedTransactions === undefined && before.d2PostedTransactions === undefined ? {} : {
      d2PostedTransactions: { present: state.d2PostedTransactions !== undefined,
        changes: changes(d2PostingIndex(state.d2PostedTransactions), d2PostingIndex(before.d2PostedTransactions)) } }),
    ...(state.retirementDistributionAllocations === undefined && before.retirementDistributionAllocations === undefined ? {} : {
      retirementDistributionAllocations: { present: state.retirementDistributionAllocations !== undefined,
        changes: changes(retirementIndex(state.retirementDistributionAllocations), retirementIndex(before.retirementDistributionAllocations)) } }),
    ...(state.fsaRestrictedEvents === undefined && before.fsaRestrictedEvents === undefined ? {} : {
      fsaRestrictedEvents: { present: state.fsaRestrictedEvents !== undefined,
        changes: changes(checkpointIndex(state, "fsaRestrictedEvents"), checkpointIndex(before, "fsaRestrictedEvents")) } }),
    ...(state.ssaMedicarePayments === undefined && before.ssaMedicarePayments === undefined ? {} : {
      ssaMedicarePayments: { present: state.ssaMedicarePayments !== undefined,
        changes: changes(indexedRecords.get(state.ssaMedicarePayments ?? {})?.index
          ?? new PersistentStringIndex(Object.entries(state.ssaMedicarePayments ?? {})),
        indexedRecords.get(before.ssaMedicarePayments ?? {})?.index
          ?? new PersistentStringIndex(Object.entries(before.ssaMedicarePayments ?? {}))) } }),
    ...Object.fromEntries(medicareHistoryKeys.filter(key => state[key] !== undefined || before[key] !== undefined)
      .map(key => [key, { present: state[key] !== undefined, changes: changes(checkpointIndex(state, key), checkpointIndex(before, key)) }])),
  };
};
const claimGroup = (category: string, balanceEntityId?: string): string => `${category}\u0000${balanceEntityId ?? ""}`;

/** Establish indexed execution once at the opening authority boundary. */
export const createIndexedExecutionState = (opening: AuthoritativeState, suppliedHistoryMeter?: SettlementHistoryMeter): AuthoritativeState => {
  assertMedicareRouteHistoryRuntimeInactive(opening);
  return forkIndexedExecutionState(opening, suppliedHistoryMeter);
};

const forkIndexedExecutionState = (opening: AuthoritativeState, suppliedHistoryMeter?: SettlementHistoryMeter, lockHistory = true,
  source?: ReturnType<typeof medicareMonthObservation>): AuthoritativeState => {
  const existing = executionStateIndexes.get(opening);
  // A private immutable snapshot can share the native structural index.
  // New receipts are validated on insertion, and replay reobserves their
  // publishers independently. Historical SSA formats keep their own path.
  const reuseCheckpoint = checkpointSnapshots.has(opening) && existing?.validatedSsa?.nativeOriginalsOnly === true;
  if (existing === undefined) {
    if (source === undefined) validateAuthoritativeState(opening);
    else validateState(opening, undefined, source);
  }
  // Check exposed history before normalization can reconstruct an identity
  // array from its private index and accidentally repair caller tampering.
  else if (existing.validatedSsa !== undefined && !reuseCheckpoint) validateSsaMedicarePayments(opening, source);
  const recognitionClaims = existing?.recognitionClaims.fork() ?? new PersistentStringIndex<string>();
  const settlementClaims = existing?.settlementClaims.fork() ?? new PersistentStringIndex<string>();
  const activeClaims = existing?.activeClaims.fork() ?? new PersistentStringIndex<PersistentStringIndex<ObligationOrRight>>();
  const expenseOutstanding = { amount: existing?.expenseOutstanding.amount };
  const pendingClaimIds = new Set(existing?.pendingClaimIds);
  const pendingSettlementIds = new Set(existing?.pendingSettlementIds);
  const historyMeter = existing?.historyMeter ?? suppliedHistoryMeter;
  if (opening.fsaRestrictedEvents !== undefined) {
    try { historyMeter?.({ executionStateIndexRebuilds: existing === undefined ? 1 : 0,
      executionStateIndexForks: existing !== undefined ? 1 : 0 }); }
    catch { /* Engineering observation cannot affect execution. */ }
  }
  const updateClaim = (key: string, previous: ObligationOrRight | undefined, next: ObligationOrRight | undefined): void => {
    if (expenseOutstanding.amount !== undefined) {
      if (previous?.category === "expense_payable") expenseOutstanding.amount = expenseOutstanding.amount.minus(previous.outstandingAmount);
      if (next?.category === "expense_payable") expenseOutstanding.amount = expenseOutstanding.amount.plus(next.outstandingAmount);
    }
    pendingClaimIds.add(key);
    const appended = previous === undefined || next === undefined || previous.originatingRecognitionId !== next.originatingRecognitionId
      ? undefined : settlementIdentityAppendsSince(next.settlementIds, previous.settlementIds);
    const monotonic = appended !== undefined;
    if (previous !== undefined) {
      if (!monotonic) {
        recognitionClaims.delete(previous.originatingRecognitionId);
        for (const settlement of previous.settlementIds) settlementClaims.delete(settlement);
      }
      const groupKey = claimGroup(previous.category, previous.balanceEntityId);
      const group = activeClaims.get(groupKey)?.fork();
      if (group !== undefined) { group.delete(key); if (group.size === 0) activeClaims.delete(groupKey); else activeClaims.set(groupKey, group); }
    }
    if (next !== undefined) {
      const owner = recognitionClaims.get(next.originatingRecognitionId);
      if (owner !== undefined && owner !== key) failValidation({ severity: "error", code: issueCodes.duplicateRecognition,
        message: `Recognition ${next.originatingRecognitionId} is claimed by multiple claims`, entityType: "claim",
        entityId: next.id, fieldPath: "originatingRecognitionId", relatedIds: [owner, next.originatingRecognitionId] });
      if (!monotonic) recognitionClaims.set(next.originatingRecognitionId, key);
      for (const settlement of appended ?? next.settlementIds) {
        const settlementOwner = settlementClaims.get(settlement);
        if (settlementOwner !== undefined && settlementOwner !== key) failValidation({ severity: "error", code: issueCodes.duplicateSettlement,
          message: `Settlement ${settlement} is claimed by multiple claims`, entityType: "claim", entityId: next.id,
          fieldPath: "settlementIds", relatedIds: [settlementOwner, settlement] });
        settlementClaims.set(settlement, key);
        pendingSettlementIds.add(settlement);
      }
      if (next.outstandingAmount.isPositive()) {
        const groupKey = claimGroup(next.category, next.balanceEntityId);
        const group = activeClaims.get(groupKey)?.fork() ?? new PersistentStringIndex<ObligationOrRight>();
        group.set(key, next); activeClaims.set(groupKey, group);
      }
    }
  };
  const makeRecord = <T extends object>(record: Record<string, T>, mutable: boolean,
    changed?: (key: string, previous: T | undefined, next: T | undefined) => void,
    normalize?: (value: T) => T): Record<string, T> => {
    const previous = indexedRecords.get(record) as IndexedRecord<T> | undefined;
    const next = indexedRecord(previous?.index.fork() ?? new PersistentStringIndex(Object.entries(record).map(([key, value]) =>
      [key, normalize === undefined ? (mutable ? { ...value } : value) : normalize(value)] as const)), mutable, changed, normalize);
    if (previous !== undefined) for (const key of previous.dirty) next.dirty.add(key);
    return next.record;
  };
  const state: AuthoritativeState = {
    accounts: makeRecord(opening.accounts, true), positions: makeRecord(opening.positions, true),
    liabilities: makeRecord(opening.liabilities, true), obligations: makeRecord(opening.obligations, false, updateClaim, value => normalizeExecutionClaim(value, historyMeter)),
    identities: indexedIdentityRegistry(opening.identities),
    ...(opening.contributions === undefined ? {} : { contributions: makeRecord(opening.contributions, false, undefined, freezePayment) }),
    ...(opening.contingentPositions === undefined ? {} : { contingentPositions: makeRecord(opening.contingentPositions, true) }),
    ...(opening.ssaMedicarePayments === undefined ? {} : { ssaMedicarePayments: makeRecord(opening.ssaMedicarePayments, false, undefined, freezePayment) }),
    ...(opening.d2SettlementReceipts === undefined ? {} : { d2SettlementReceipts: makeRecord(opening.d2SettlementReceipts, false, d2ReceiptWrite, freezePayment) }),
    ...(opening.d2PostedTransactions === undefined ? {} : { d2PostedTransactions: cloneD2PostingRecord(opening.d2PostedTransactions) }),
    ...(opening.retirementDistributionAllocations === undefined ? {} : { retirementDistributionAllocations: cloneRetirementRecord(opening.retirementDistributionAllocations) }),
    ...(opening.fsaRestrictedEvents === undefined ? {} : { fsaRestrictedEvents: makeRecord(opening.fsaRestrictedEvents, false, fsaRestrictedWrite, freezePayment) }),
    ...copyMedicareHistory(opening),
  };
  const medicareHistory = medicareStructures.get(opening);
  if (medicareHistory !== undefined) medicareStructures.set(state, medicareHistory);
  const medicareAdmission = exactMedicareAdmission(opening);
  if (medicareAdmission !== undefined && matchesMedicareAdmission(state, medicareAdmission))
    medicareAdmissions.set(state, medicareAdmission);
  if (lockHistory) lockMedicareHistoryMaps(state);
  const receiptHistory = d2ReceiptHistories.get(opening);
  if (receiptHistory !== undefined) d2ReceiptHistories.set(state, receiptHistory);
  const postingHistory = d2PostingHistories.get(opening);
  if (postingHistory !== undefined) d2PostingHistories.set(state, postingHistory);
  const retirementHistory = retirementHistories.get(opening);
  const fsaHistory = fsaRestrictedIndexes.get(opening);
  // A decoded opening contains plain proof records. makeRecord freezes new
  // proof objects for that opening, so its validated raw index is not a
  // persistent ancestor of the fork. Admit the copied baseline before a
  // checkpoint delta can append to it. Indexed openings share proof objects.
  const copiedFsaOpening = opening.fsaRestrictedEvents !== undefined && !indexedRecords.has(opening.fsaRestrictedEvents);
  if (fsaHistory !== undefined && !copiedFsaOpening) fsaRestrictedIndexes.set(state, fsaHistory);
  if (retirementHistory !== undefined) retirementHistories.set(state, retirementHistory);
  if (existing === undefined) for (const [key, claim] of Object.entries(state.obligations)) updateClaim(key, undefined, claim);
  if (existing === undefined) { pendingClaimIds.clear(); pendingSettlementIds.clear(); }
  executionStateIndexes.set(state, { recognitionClaims, settlementClaims, activeClaims, expenseOutstanding, pendingClaimIds, pendingSettlementIds,
    ...(existing?.validatedResources === undefined ? {} : { validatedResources: existing.validatedResources }),
    ...(existing?.validatedSsa === undefined || checkpointSnapshots.has(opening) && !reuseCheckpoint
      ? {} : { validatedSsa: existing.validatedSsa }),
    ...(historyMeter === undefined ? {} : { historyMeter }) });
  if (copiedFsaOpening) {
    assertFsaRestrictedPrefix(opening, state);
    validateFsaRestrictedHistory(state);
  }
  const checkpointRoots = checkpointRecordAncestry.get(opening);
  if (checkpointRoots !== undefined) checkpointRecordAncestry.set(state, checkpointRoots);
  retainMedicareCandidateRoot(opening, state);
  return retainMedicareBoundaryScope(opening, state);
};

export const activeAuthoritativeClaims = (state: AuthoritativeState, category: string, balanceEntityId?: string): readonly ObligationOrRight[] => {
  const indexed = executionStateIndexes.get(state);
  if (indexed === undefined) return Object.values(state.obligations).filter(claim => claim.category === category
    && (balanceEntityId === undefined || claim.balanceEntityId === balanceEntityId) && claim.outstandingAmount.isPositive());
  if (balanceEntityId !== undefined) return Array.from(indexed.activeClaims.get(claimGroup(category, balanceEntityId))?.entries() ?? [], ([, claim]) => claim);
  const results: ObligationOrRight[] = [];
  for (const [key, group] of indexed.activeClaims.entries()) if (key.startsWith(`${category}\u0000`))
    for (const [, claim] of group.entries()) results.push(claim);
  return results;
};

export const outstandingExpenseClaimsAmount = (state: AuthoritativeState, currency: Currency): Money => {
  const total = executionStateIndexes.get(state)?.expenseOutstanding;
  const amount = total?.amount ?? activeAuthoritativeClaims(state, "expense_payable")
    .reduce((sum, claim) => sum.plus(claim.outstandingAmount), Money.zero(currency));
  if (total) total.amount = amount;
  return amount;
};

export const authoritativeClaimHistory = (state: AuthoritativeState): Iterable<ObligationOrRight> & {
  readonly hasClaimIdentity: (claimId: string, recognitionId: string) => boolean;
} => ({
  *[Symbol.iterator]() { yield* Object.values(state.obligations); },
  hasClaimIdentity: (claimId, recognitionId) => state.obligations[claimId] !== undefined ||
    (executionStateIndexes.get(state)?.recognitionClaims.has(recognitionId)
      ?? Object.values(state.obligations).some(claim => claim.originatingRecognitionId === recognitionId)),
});

const stableUnique = <T extends string>(values: readonly T[] | undefined): T[] =>
  [...new Set(values ?? [])].sort() as T[];

export const createAuthoritativeIdentityRegistry = (
  draft: Partial<AuthoritativeIdentityRegistry> = {},
): AuthoritativeIdentityRegistry => ({
  postedTransactionIds: Object.freeze(stableUnique(draft.postedTransactionIds)),
  recognitionIds: Object.freeze(stableUnique(draft.recognitionIds)),
  settlementIds: Object.freeze(stableUnique(draft.settlementIds)),
  generatedOccurrenceKeys: Object.freeze(stableUnique(draft.generatedOccurrenceKeys)),
  externalIdempotencyKeys: Object.freeze(stableUnique(draft.externalIdempotencyKeys)),
});

const copyAuthoritativeState = (draft: AuthoritativeStateDraft): AuthoritativeState => ({
  accounts: Object.fromEntries(Object.entries(draft.accounts ?? {}).map(([key, value]) => [key, { ...value }])),
  positions: Object.fromEntries(Object.entries(draft.positions ?? {}).map(([key, value]) => [key, { ...value,
    ...(value.fixedIncome === undefined ? {} : { fixedIncome: freezePayment(value.fixedIncome) }) }])),
  liabilities: Object.fromEntries(Object.entries(draft.liabilities ?? {}).map(([key, value]) => [key, { ...value }])),
  obligations: Object.fromEntries(Object.entries(draft.obligations ?? {}).map(([key, value]) => [key, materializeClaimLifecycle(value)])),
  identities: createAuthoritativeIdentityRegistry(draft.identities),
  ...(draft.contributions === undefined ? {} : { contributions: { ...draft.contributions } }),
  ...(draft.contingentPositions === undefined ? {} : { contingentPositions: Object.fromEntries(Object.entries(draft.contingentPositions).map(([key, value]) => [key, { ...value }])) }),
  ...(draft.ssaMedicarePayments === undefined ? {} : { ssaMedicarePayments: Object.fromEntries(Object.entries(draft.ssaMedicarePayments).map(([key, value]) => [key, freezePayment(value)])) }),
  ...(draft.d2SettlementReceipts === undefined ? {} : { d2SettlementReceipts: indexedRecord(new PersistentStringIndex(
    Object.entries(draft.d2SettlementReceipts).map(([key, value]) => [key, freezePayment(value)] as const)), false, d2ReceiptWrite, freezePayment).record }),
  ...(draft.d2PostedTransactions === undefined ? {} : { d2PostedTransactions: cloneD2PostingRecord(draft.d2PostedTransactions) }),
  ...(draft.retirementDistributionAllocations === undefined ? {} : { retirementDistributionAllocations: cloneRetirementRecord(draft.retirementDistributionAllocations) }),
  ...(draft.fsaRestrictedEvents === undefined ? {} : { fsaRestrictedEvents: indexedRecord(new PersistentStringIndex(
    Object.entries(draft.fsaRestrictedEvents).map(([key, value]) => [key, freezePayment(value)] as const)), false, fsaRestrictedWrite, freezePayment).record }),
  ...copyMedicareHistory(draft),
});

export const createAuthoritativeState = (draft: AuthoritativeStateDraft = {}): AuthoritativeState => {
  const hasHistory = medicareHistoryKeys.some(key => key in draft);
  if (hasHistory) {
    for (const kind of identityKinds) {
      const ids = draft.identities?.[kind] ?? [];
      requireMedicareHistory(identityArrays.has(ids) || new Set<string>(ids).size === ids.length, "Duplicate Medicare archive actual identity");
    }
  }
  const state = copyAuthoritativeState(draft);
  const source = hasHistory ? medicareMonthObservation() : undefined;
  // Receipt identities must already exist on import; reconciliation must not
  // manufacture missing posting authority for caller-supplied history.
  validateSsaMedicarePayments(state, source);
  validateD2PostingHistory(state, source);
  validateD2SettlementReceipts(state);
  validateFsaRestrictedHistory(state, true);
  if (source === undefined) {
    reconcileClaimIdentityHistory(state);
    validateAuthoritativeState(state);
    return retainMedicareBoundaryScope(draft, state.fsaRestrictedEvents === undefined ? state : forkIndexedExecutionState(state));
  }
  assertExactMedicareClaimHistory(state);
  const indexed = forkIndexedExecutionState(state, undefined, true, source);
  validateState(indexed, undefined, source);
  const structure = medicareStructures.get(indexed)!;
  const dependencies = new PersistentStringIndex<PersistentStringIndex<string>>();
  checkMedicareRouteMonths(indexed, structure, Array.from(structure.months.entries(), ([key]) => key), source, dependencies);
  source.verify();
  medicareAdmissions.set(indexed, { structure, dependencies });
  return retainMedicareBoundaryScope(draft, indexed);
};

/** Materialize a live execution root for a caller that separately observes
 * its sources at release. Cold imports always use createAuthoritativeState. */
export const materializeExecutionState = (state: AuthoritativeState): AuthoritativeState => {
  if (!executionStateIndexes.has(state)) {
    const validated = createAuthoritativeState(state);
    if (state.fsaRestrictedEvents === undefined || !executionStateIndexes.has(validated))
      return retainMedicareBoundaryScope(state, validated);
    state = validated;
  }
  validateAuthoritativeState(state);
  const materialized = copyAuthoritativeState(state);
  reconcileClaimIdentityHistory(materialized);
  lockMedicareHistoryMaps(materialized);
  return retainMedicareBoundaryScope(state, materialized);
};

export const cloneAuthoritativeState = (state: AuthoritativeState): AuthoritativeState => {
  validateRetirementDistributions(state);
  validateD2PostedTransactions(state);
  validateD2SettlementReceipts(state);
  if (!executionStateIndexes.has(state)) {
    if (medicareStructures.has(state)) return forkIndexedExecutionState(state);
    return retainMedicareBoundaryScope(state, createAuthoritativeState(state));
  }
  if (![state.accounts, state.positions, state.liabilities, state.obligations].every(record => indexedRecords.has(record))
    || !identityIndexes.has(state.identities)) return retainMedicareBoundaryScope(state, forkIndexedExecutionState(createAuthoritativeState(state)));
  validateMedicareRouteHistoryStructure(state);
  const candidate = forkIndexedExecutionState(state);
  const writer = medicareWriterAdmissions.get(state);
  if (writer?.active) medicareWriterAdmissions.set(candidate, writer);
  const pendingClaimIds = executionStateIndexes.get(candidate)!.pendingClaimIds;
  for (const key of pendingClaimIds) {
    const claim = candidate.obligations[key];
    if (claim === undefined) continue;
    if (!candidate.identities.recognitionIds.includes(claim.originatingRecognitionId))
      registerAuthoritativeIdentity(candidate.identities, "recognitionIds", claim.originatingRecognitionId);
  }
  const pendingSettlementIds = executionStateIndexes.get(candidate)!.pendingSettlementIds;
  for (const settlement of pendingSettlementIds) if (!candidate.identities.settlementIds.includes(settlement))
    registerAuthoritativeIdentity(candidate.identities, "settlementIds", settlement);
  pendingSettlementIds.clear();
  pendingClaimIds.clear();
  validateAuthoritativeState(candidate);
  return candidate;
};

type IdentityKind = keyof AuthoritativeIdentityRegistry;

const duplicateCode = (kind: IdentityKind): string => {
  switch (kind) {
    case "postedTransactionIds": return issueCodes.duplicateTransaction;
    case "recognitionIds": return issueCodes.duplicateRecognition;
    case "settlementIds": return issueCodes.duplicateSettlement;
    case "generatedOccurrenceKeys": return issueCodes.duplicateGeneratedOccurrence;
    case "externalIdempotencyKeys": return issueCodes.duplicateExternalIdempotencyKey;
  }
};

const identityLabel = (kind: IdentityKind): string => {
  switch (kind) {
    case "postedTransactionIds": return "transaction";
    case "recognitionIds": return "recognition";
    case "settlementIds": return "settlement";
    case "generatedOccurrenceKeys": return "generated occurrence";
    case "externalIdempotencyKeys": return "external idempotency key";
  }
};

export const registerAuthoritativeIdentity = <Kind extends IdentityKind>(
  registry: AuthoritativeIdentityRegistry,
  kind: Kind,
  identity: AuthoritativeIdentityRegistry[Kind][number],
): void => {
  const indexed = identityIndexes.get(registry)?.[kind];
  if (indexed !== undefined) {
    if (indexed.has(identity)) failValidation({ severity: "error", code: duplicateCode(kind),
      message: `Duplicate ${identityLabel(kind)} ${identity}`, entityType: "authoritative_identity", entityId: identity, fieldPath: kind });
    indexed.set(identity, identity);
    Object.assign(registry, { [kind]: identityArray(indexed.fork()) });
    return;
  }
  const values = [...registry[kind]] as string[];
  if (values.includes(identity)) {
    failValidation({
      severity: "error",
      code: duplicateCode(kind),
      message: `Duplicate ${identityLabel(kind)} ${identity}`,
      entityType: "authoritative_identity",
      entityId: identity,
      fieldPath: kind,
    });
  }
  values.push(identity);
  values.sort();
  Object.assign(registry, { [kind]: Object.freeze(values) });
};

const stateTargetMissing = (transaction: AccountingTransaction, targetType: string, targetId: string): never =>
  failValidation({
    severity: "error",
    code: issueCodes.stateTargetNotFound,
    message: `Unknown ${targetType} ${targetId} in transaction ${transaction.id}`,
    entityType: targetType,
    entityId: targetId,
    relatedIds: [transaction.id],
  });

export const validateAuthoritativeState = (state: AuthoritativeState, transactionId?: string): void => {
  const source = state.medicareRouteMonths === undefined ? undefined : medicareMonthObservation();
  validateState(state, transactionId, source);
  source?.verify();
};

function validateState(state: AuthoritativeState, transactionId?: string, source?: ReturnType<typeof medicareMonthObservation>): void {
  validateMedicareRouteHistoryStructure(state);
  validateD2PostingHistory(state, source);
  validateRetirementDistributions(state);
  validateD2SettlementReceipts(state);
  validateFsaRestrictedHistory(state, true);
  const validatedSsa = validateSsaMedicarePayments(state, source);
  const execution = executionStateIndexes.get(state), priorResources = execution?.validatedResources;
  const resourceRoots = Object.fromEntries((["accounts", "positions", "contributions", "contingentPositions"] as const)
    .map(key => [key, checkpointIndex(state, key)])) as NonNullable<ExecutionStateIndex["validatedResources"]>;
  // Balance/price movements do not invalidate a historical contribution's
  // reference. Deletion, currency or unit changes still check all dependents.
  const accountReferenceChanged = !indexedRecords.has(state.accounts) || resourceRoots.accounts!.changesSince(priorResources?.accounts ?? new PersistentStringIndex<object>()).changes.some(c => {
    const a = c.before as AuthoritativeState["accounts"][string] | undefined, b = c.after as AuthoritativeState["accounts"][string] | undefined;
    return a !== undefined && (b === undefined || !a.cash.currency.equals(b.cash.currency));
  });
  const positionReferenceChanged = !indexedRecords.has(state.positions) || resourceRoots.positions!.changesSince(priorResources?.positions ?? new PersistentStringIndex<object>()).changes.some(c => {
    const a = c.before as AuthoritativeState["positions"][string] | undefined, b = c.after as AuthoritativeState["positions"][string] | undefined;
    return a !== undefined && (b === undefined || !a.quantity.unit.equals(b.quantity.unit) || !a.price.currency.equals(b.price.currency));
  });
  const resourceEntries = <T extends object>(key: "contributions" | "contingentPositions", record: Record<string, T>, full: boolean): readonly (readonly [string, T])[] =>
    execution === undefined || !indexedRecords.has(record) || full ? Object.entries(record) : resourceRoots[key]!.changesSince(priorResources?.[key] ?? new PersistentStringIndex<object>()).changes
      .flatMap(c => c.after === undefined ? [] : [[c.key, c.after as T] as const]);
  for (const [id, entry] of resourceEntries("contributions", state.contributions ?? {}, accountReferenceChanged)) {
    const account = state.accounts[entry.accountId];
    const invalid = (fieldPath: string, requirement: string): never => failValidation({
      severity: "error", code: issueCodes.ruleInputInvalid, entityType: "contribution", entityId: id,
      operation: "Committed contribution", requirement, fieldPath, message: "Invalid committed contribution ledger entry. " + requirement,
      personId: entry.personId, accountId: entry.accountId, at: entry.at, taxYear: entry.at.slice(0,4), character: entry.character,
      relatedIds: [entry.accountId, entry.personId, ...(entry.incomeId ? [entry.incomeId] : [])],
    });
    if (id !== entry.id) invalid("id", "The ledger key differs from the contribution identifier");
    if (entry.amount.isNegative()) invalid("amount", "The recorded contribution is negative");
    if (account === undefined) invalid("accountId", "The contribution account is missing");
    else if (!entry.amount.currency.equals(account.cash.currency)) invalid("amount.currency", "The contribution and account currencies differ");
    for (const [index, bucket] of entry.buckets.entries()) {
      const path = "buckets." + index;
      if (bucket.amount.isNegative()) invalid(path + ".amount", "Recorded annual usage is negative");
      if (!bucket.amount.currency.equals(entry.amount.currency)) invalid(path + ".amount", "Annual usage and contribution currencies differ");
      if (!bucket.annualLimit.currency.equals(entry.amount.currency)) invalid(path + ".annualLimit", "Annual limit and contribution currencies differ");
      if (bucket.annualLimit.isNegative()) invalid(path + ".annualLimit", "The annual limit is negative");
      if (bucket.amount.compare(entry.amount) > 0) invalid(path + ".amount", "Annual usage exceeds the recorded contribution");
    }
    if (entry.eligibleDeduction?.isNegative()) invalid("eligibleDeduction", "The deduction is negative");
    if (entry.eligibleDeduction && entry.eligibleDeduction.compare(entry.amount) > 0) invalid("eligibleDeduction", "The deduction exceeds the recorded contribution");
  }
  for (const [id, entry] of resourceEntries("contingentPositions", state.contingentPositions ?? {}, positionReferenceChanged)) {
    const position = state.positions[id];
    if (id !== entry.positionId || !position || !entry.quantity.unit.equals(position.quantity.unit) || !entry.carryingValue.currency.equals(position.price.currency) || entry.quantity.amount.isNegative() || entry.carryingValue.isNegative())
      failValidation({ severity: "error", code: issueCodes.negativePositionInvariant, message: "Invalid contingent workplace position", entityType: "position", entityId: id });
  }
  const entries = <T extends object>(record: Record<string, T>, full = false): readonly (readonly [string, T])[] => {
    const indexed = executionStateIndexes.has(state) && !full ? indexedRecords.get(record) : undefined;
    return indexed === undefined ? Object.entries(record)
      : [...indexed.dirty].flatMap(key => record[key] === undefined ? [] : [[key, record[key]!] as const]);
  };
  const accountEntries = entries(state.accounts);
  const accountDeleted = [...(indexedRecords.get(state.accounts)?.dirty ?? [])].some(key => state.accounts[key] === undefined);
  const positionEntries = entries(state.positions, accountDeleted);
  const liabilityEntries = entries(state.liabilities);
  const claimEntries = entries(state.obligations);
  const validateRecordIdentity = (collection: string, entityType: string, key: string, id: string): void => {
    if (key !== id) {
      failValidation({
        severity: "error",
        code: issueCodes.stateEntityIdentityMismatch,
        message: `${entityType} record key ${key} does not match contained id ${id}`,
        entityType,
        entityId: id,
        fieldPath: `${collection}.${key}.id`,
        relatedIds: [key, id],
      });
    }
  };
  for (const [key, account] of accountEntries) validateRecordIdentity("accounts", "account", key, account.id);
  for (const [key, position] of positionEntries) {
    validateRecordIdentity("positions", "position", key, position.id);
    if (state.accounts[position.accountId] === undefined) {
      failValidation({
        severity: "error",
        code: issueCodes.stateTargetNotFound,
        message: `Position ${position.id} references missing account ${position.accountId}`,
        entityType: "position",
        entityId: position.id,
        fieldPath: `positions.${key}.accountId`,
        relatedIds: [position.accountId],
      });
    }
  }
  for (const [key, liability] of liabilityEntries) validateRecordIdentity("liabilities", "liability", key, liability.id);
  for (const [key, claim] of claimEntries) validateRecordIdentity("obligations", "claim", key, claim.id);
  for (const [, account] of accountEntries) {
    if (account.cash.isNegative()) {
      failValidation({
        severity: "error",
        code: issueCodes.negativeCashInvariant,
        message: `Accepted transaction ${transactionId ?? "state transition"} creates prohibited negative cash in ${account.id}`,
        entityType: "account",
        entityId: account.id,
        ...(transactionId === undefined ? {} : { relatedIds: [transactionId] }),
      });
    }
  }
  for (const [, liability] of liabilityEntries) {
    if (liability.balance.isNegative()) {
      failValidation({
        severity: "error",
        code: issueCodes.negativeLiabilityInvariant,
        message: `Accepted transaction ${transactionId ?? "state transition"} creates a negative liability balance in ${liability.id}`,
        entityType: "liability",
        entityId: liability.id,
        ...(transactionId === undefined ? {} : { relatedIds: [transactionId] }),
      });
    }
  }
  for (const [, position] of positionEntries) {
    const fixedIncome = position.fixedIncome;
    if (fixedIncome !== undefined) {
      civilDate(fixedIncome.at);
      if (fixedIncome.basis !== null && (!fixedIncome.basis.currency.equals(USD) || fixedIncome.basis.isNegative() ||
          !fixedIncome.basis.amount.fitsScale(2)) ||
          fixedIncome.previouslyRecognizedFederalInterest != null &&
          (!fixedIncome.previouslyRecognizedFederalInterest.currency.equals(USD) ||
            fixedIncome.previouslyRecognizedFederalInterest.isNegative() ||
            !fixedIncome.previouslyRecognizedFederalInterest.amount.fitsScale(2)))
        throw new Error("FIXED_INCOME_INVALID_POSITION_BASIS");
    }
    if (position.quantity.isNegative() || position.price.isNegative() || position.carryingValue.isNegative()) {
      failValidation({
        severity: "error",
        code: issueCodes.negativePositionInvariant,
        message: `Accepted transaction ${transactionId ?? "state transition"} creates a negative position balance in ${position.id}`,
        entityType: "position",
        entityId: position.id,
        ...(transactionId === undefined ? {} : { relatedIds: [transactionId] }),
      });
    }
  }
  for (const record of [state.accounts, state.positions, state.liabilities, state.obligations]) indexedRecords.get(record)?.dirty.clear();
  if (execution !== undefined) {
    execution.validatedResources = resourceRoots;
    // Qualification lineage belongs only to a completely validated live root.
    if (validatedSsa === undefined) delete execution.validatedSsa;
    else execution.validatedSsa = validatedSsa;
  }
};

const reconcileClaimIdentityHistory = (state: AuthoritativeState): void => {
  const recognitionClaims = new Map<string, string>();
  const settlementClaims = new Map<string, string>();
  const recognitionIds = new Set<string>(state.identities.recognitionIds);
  const settlementIds = new Set<string>(state.identities.settlementIds);
  for (const claim of Object.values(state.obligations)) {
    const priorRecognitionClaim = recognitionClaims.get(claim.originatingRecognitionId);
    if (priorRecognitionClaim !== undefined && priorRecognitionClaim !== claim.id) {
      failValidation({ severity: "error", code: issueCodes.duplicateRecognition, message: `Recognition ${claim.originatingRecognitionId} is claimed by multiple claims`, entityType: "claim", entityId: claim.id, fieldPath: "originatingRecognitionId", relatedIds: [priorRecognitionClaim, claim.originatingRecognitionId] });
    }
    recognitionClaims.set(claim.originatingRecognitionId, claim.id);
    recognitionIds.add(claim.originatingRecognitionId);
    for (const settlementId of claim.settlementIds) {
      const priorSettlementClaim = settlementClaims.get(settlementId);
      if (priorSettlementClaim !== undefined && priorSettlementClaim !== claim.id) {
        failValidation({ severity: "error", code: issueCodes.duplicateSettlement, message: `Settlement ${settlementId} is claimed by multiple claims`, entityType: "claim", entityId: claim.id, fieldPath: "settlementIds", relatedIds: [priorSettlementClaim, settlementId] });
      }
      settlementClaims.set(settlementId, claim.id);
      settlementIds.add(settlementId);
    }
  }
  Object.assign(state.identities, {
    recognitionIds: Object.freeze([...recognitionIds].sort()),
    settlementIds: Object.freeze([...settlementIds].sort()),
  });
};

type CurrencyIndexedField = "accounts" | "positions" | "liabilities" | "contributions" | "contingentPositions" | "ssaMedicarePayments" | "d2SettlementReceipts";
const currencyCheckedIndexes = new WeakMap<Currency, Partial<Record<CurrencyIndexedField, PersistentStringIndex<object>>>>();

export const assertAuthoritativeStateCurrency = (state: AuthoritativeState, currency: Currency): void => {
  const prior = currencyCheckedIndexes.get(currency) ?? {};
  const checked: Partial<Record<CurrencyIndexedField, PersistentStringIndex<object>>> = {};
  let visitedNodes = 0, checkedEntries = 0;
  const entries = <T extends object>(field: CurrencyIndexedField, record: Record<string, T>): readonly (readonly [string, T])[] => {
    const indexed = indexedRecords.get(record);
    if (indexed === undefined) { const values = Object.entries(record); checkedEntries += values.length; return values; }
    // Entity writes replace persistent values, including writes through mutable
    // views. Dirty flags are insufficient: structural validation may already
    // have cleared them before this currency boundary runs.
    const snapshot = indexed.index.fork();
    const delta = snapshot.changesSince(prior[field] ?? new PersistentStringIndex<object>());
    visitedNodes += delta.visitedNodes;
    checked[field] = snapshot;
    const values = delta.changes.flatMap(change => change.after === undefined ? [] : [[change.key, change.after as T] as const]);
    checkedEntries += values.length;
    return values;
  };
  const assertCurrency = (amount: Money, fieldPath: string, entityType: string, entityId: string): void => {
    if (!amount.currency.equals(currency)) {
      failValidation({
        severity: "error",
        code: issueCodes.runBaseCurrencyMismatch,
        message: `${fieldPath} uses ${amount.currency.code} but run base currency is ${currency.code}`,
        entityType,
        entityId,
        fieldPath,
        relatedIds: [amount.currency.code, currency.code],
      });
    }
  };
  for (const [key, account] of entries("accounts", state.accounts)) assertCurrency(account.cash, `accounts.${key}.cash`, "account", account.id);
  for (const [key, entry] of entries("contributions", state.contributions ?? {})) {
    assertCurrency(entry.amount, `contributions.${key}.amount`, "contribution", key);
    if (entry.eligibleDeduction) assertCurrency(entry.eligibleDeduction, `contributions.${key}.eligibleDeduction`, "contribution", key);
    for (const bucket of entry.buckets) { assertCurrency(bucket.amount, `contributions.${key}.bucket.amount`, "contribution", key); assertCurrency(bucket.annualLimit, `contributions.${key}.bucket.annualLimit`, "contribution", key); }
  }
  for (const [key, entry] of entries("contingentPositions", state.contingentPositions ?? {})) assertCurrency(entry.carryingValue, `contingentPositions.${key}.carryingValue`, "position", key);
  for (const [key, entry] of entries("ssaMedicarePayments", state.ssaMedicarePayments ?? {})) {
    assertCurrency(entry.payable.grossPayable, `ssaMedicarePayments.${key}.gross`, "ssa_medicare_payment", key);
    assertCurrency(entry.netBank, `ssaMedicarePayments.${key}.netBank`, "ssa_medicare_payment", key);
  }
  for (const [key, receipt] of entries("d2SettlementReceipts", state.d2SettlementReceipts ?? {}))
    for (const amount of d2ReceiptAmounts(receipt)) assertCurrency(amount, `d2SettlementReceipts.${key}`, "d2_settlement_receipt", key);
  const postingIndex = d2PostingIndex(state.d2PostedTransactions);
  for (const change of postingIndex.changesSince(d2PostingCurrencyChecks.get(currency) ?? new PersistentStringIndex<object>()).changes) {
    if (change.after === undefined) continue;
    const proof = state.d2PostedTransactions![accountingTransactionId(change.key)]!;
    for (const leg of proof.transaction.legs) assertCurrency(leg.amount, `d2PostedTransactions.${change.key}`, "d2_posted_transaction", change.key);
  }
  d2PostingCurrencyChecks.set(currency, postingIndex);
  for (const [key, liability] of entries("liabilities", state.liabilities)) assertCurrency(liability.balance, `liabilities.${key}.balance`, "liability", liability.id);
  for (const [key, position] of entries("positions", state.positions)) {
    assertCurrency(position.price, `positions.${key}.price`, "position", position.id);
    assertCurrency(position.carryingValue, `positions.${key}.carryingValue`, "position", position.id);
  }
  // Publish only successful checks. Optional statutory/receipt ledgers retain
  // their existing validation and currency checks, including D2 archives.
  currencyCheckedIndexes.set(currency, checked);
  try { executionStateIndexes.get(state)?.historyMeter?.({ stateCurrencyEntriesChecked: checkedEntries, stateCurrencyIndexNodesVisited: visitedNodes }); }
  catch { /* Observational counters cannot affect validation. */ }
};

const commitCandidate = (target: AuthoritativeState, candidate: AuthoritativeState): void => {
  assertMedicareRouteHistoryPreserved(target, candidate);
  assertMedicareWriterAdmission(target);
  assertMedicareWriterAdmission(candidate);
  if (medicareWriterAdmissions.get(target)?.active) {
    requireMedicareHistory(medicareWriterAdmissions.get(target) === medicareWriterAdmissions.get(candidate),
      "Ordinary writer escaped its admitted Medicare candidate ancestry");
    assertOrdinaryWorkPreservesMedicareArchive(target, candidate);
  }
  assertRetirementDistributionHistoryPreserved(target, candidate);
  assertD2PostedTransactionHistoryPreserved(target, candidate);
  assertD2SettlementReceiptHistoryPreserved(target, candidate);
  assertFsaRestrictedPrefix(target, candidate);
  target.accounts = candidate.accounts;
  target.positions = candidate.positions;
  target.liabilities = candidate.liabilities;
  target.obligations = candidate.obligations;
  target.identities = candidate.identities;
  if (candidate.contributions !== undefined) target.contributions = candidate.contributions;
  if (candidate.contingentPositions !== undefined) target.contingentPositions = candidate.contingentPositions;
  if (candidate.ssaMedicarePayments !== undefined) target.ssaMedicarePayments = candidate.ssaMedicarePayments;
  else delete target.ssaMedicarePayments;
  if (candidate.d2SettlementReceipts !== undefined) target.d2SettlementReceipts = candidate.d2SettlementReceipts;
  else delete target.d2SettlementReceipts;
  if (candidate.d2PostedTransactions !== undefined) target.d2PostedTransactions = candidate.d2PostedTransactions;
  else delete target.d2PostedTransactions;
  if (candidate.retirementDistributionAllocations !== undefined) target.retirementDistributionAllocations = candidate.retirementDistributionAllocations;
  else delete target.retirementDistributionAllocations;
  if (candidate.fsaRestrictedEvents !== undefined) target.fsaRestrictedEvents = candidate.fsaRestrictedEvents;
  const fsaHistory = fsaRestrictedIndexes.get(candidate);
  if (fsaHistory !== undefined) fsaRestrictedIndexes.set(target, fsaHistory);
  const retirementHistory = retirementHistories.get(candidate);
  if (retirementHistory !== undefined) retirementHistories.set(target, retirementHistory);
  const postingHistory = d2PostingHistories.get(candidate);
  if (postingHistory !== undefined) d2PostingHistories.set(target, postingHistory);
  const receiptHistory = d2ReceiptHistories.get(candidate);
  if (receiptHistory !== undefined) d2ReceiptHistories.set(target, receiptHistory);
  const indexed = executionStateIndexes.get(candidate);
  if (indexed === undefined) executionStateIndexes.delete(target);
  else executionStateIndexes.set(target, indexed);
};

const d2Invalid = (message: string): never => failValidation({ severity: "error", code: "D2_SETTLEMENT_RECEIPT_INVALID",
  entityType: "d2_settlement_receipt", message });

const fsaEventAuthorities = new Map<string, QualifyFsaEvent>();
const fsaInvalid = (message: string): never => failValidation({ severity: "error",
  code: "FSA_RESTRICTED_HISTORY_NOT_ADMITTED", entityType: "health_fsa", message });
export function registerFsaRestrictedAuthority(publisherId: string, qualify: QualifyFsaEvent): void {
  if (!householdToken(publisherId) || fsaEventAuthorities.has(publisherId)) fsaInvalid("Duplicate or invalid FSA authority");
  fsaEventAuthorities.set(publisherId, qualify);
}

export function qualifyFsaRestrictedEvent(reference: FsaEventReference, context: FsaEventContext,
  payrollContext?: HouseholdBankEventContext): QualifiedFsaEvent {
  const { scope } = reference;
  if (!["fsa-restricted-original/v1", "fsa-restricted-original/v2"].includes(reference.version) || !/^[a-f0-9]{64}$/.test(reference.digest) ||
      ![reference.publisherId, reference.eventId, context.runId, ...[scope.householdId, scope.personId,
        scope.employerId, scope.planId, scope.planYearId]].every(householdToken) ||
      instant(context.dataCutoff) > instant(context.asOf) || instant(context.eventAt) > context.dataCutoff)
    return fsaInvalid("Invalid FSA original reference or observation boundary");
  return fsaEventAuthorities.get(reference.publisherId)?.(freezePayment(reference), freezePayment(context),
    payrollContext === undefined ? undefined : freezePayment(payrollContext)) ?? fsaInvalid("FSA publisher unavailable");
}

const fsaScopeKey = (scope: FsaEventReference["scope"]) =>
  JSON.stringify([scope.householdId, scope.personId, scope.employerId, scope.planId, scope.planYearId]);
const fsaBankScopeKey = (scope: Pick<FsaEventReference["scope"], "householdId" | "personId" | "planId" | "planYearId">) =>
  JSON.stringify([scope.householdId, scope.personId, scope.planId, scope.planYearId]);
const fsaEventKey = (ref: FsaEventReference) => JSON.stringify([fsaScopeKey(ref.scope), ref.eventId]);
const fsaCommitmentNamespace = "fsa-restricted-proof/v1";
const fsaCommitmentPrefix = idempotencyKey(fsaCommitmentNamespace, "x").slice(0, -3);
const fsaEventCommitment = (proof: FsaRestrictedProof) => idempotencyKey(fsaCommitmentNamespace, sha256(paymentValue(proof)));
const fsaRestrictedWrite = (_key: string, prior: object | undefined, next: object | undefined) => {
  if (prior !== undefined || next === undefined) fsaInvalid("Restricted FSA history is append-only");
};
interface FsaPlanHistory {
  readonly head: FsaRestrictedProof;
  readonly balance: FsaRestrictedBalance;
  readonly reservations: NonNullable<QualifiedFsaEvent["reservations"]>;
  readonly planDigest: string;
  readonly openingTransferId: string | null;
  readonly incomingClose?: FsaRestrictedProof;
  readonly funding: PersistentStringIndex<QualifiedFsaEvent["postedFunding"][number]>;
  readonly claims: PersistentStringIndex<QualifiedFsaEvent["settledClaims"][number]>;
  readonly pendingClaims: ReadonlyMap<string, QualifiedFsaEvent["pendingClaims"][number]>;
  readonly compactCatalog?: { readonly id: string; readonly digest: string };
  readonly compactElections?: PersistentStringIndex<string>;
  readonly compactRows?: PersistentStringIndex<string>;
}
interface FsaRestrictedIndex {
  readonly records: PersistentStringIndex<object>;
  readonly plans: PersistentStringIndex<FsaPlanHistory>;
  readonly aliases: PersistentStringIndex<string>;
  readonly pendingAliases: PersistentStringIndex<string>;
  readonly transfers: PersistentStringIndex<FsaRestrictedProof>;
  readonly transferDestinations: PersistentStringIndex<string>;
  readonly bankScopes: PersistentStringIndex<string>;
  readonly commitments: PersistentStringIndex<string>;
  readonly identities: PersistentStringIndex<string>;
  readonly deposits: PersistentStringIndex<number>;
  readonly receipts: PersistentStringIndex<PersistentStringIndex<D2FsaSettlementReceipt>>;
  readonly paidOriginals: PersistentStringIndex<FsaPaidHistory>;
}
const fsaRestrictedIndexes = new WeakMap<AuthoritativeState, FsaRestrictedIndex>();
export const assertFsaRestrictedPrefix = (before: AuthoritativeState, after: AuthoritativeState): void => {
  for (const c of checkpointIndex(after, "fsaRestrictedEvents").changesSince(checkpointIndex(before, "fsaRestrictedEvents")).changes)
    if (c.before !== undefined && !samePaymentValue(c.before, c.after)) fsaInvalid("Restricted FSA prefix changed");
};
const exactRestricted = (amount: Money) => amount instanceof Money && amount.currency.equals(USD) &&
  amount.amount.fitsScale(2) && !amount.isNegative();
const restrictedZero = Money.zero(USD);
const fsaPayrollContext = (state: AuthoritativeState, txId: string) => {
  const archive = state.d2PostedTransactions?.[accountingTransactionId(txId)];
  return archive?.registration.kind === "household_domain" && archive.registration.evidence.version === "household-domain-posting/v3"
    ? { archive, evidence: archive.registration.evidence } : undefined;
};
const matchesFsaRestrictedProof = (proof: FsaRestrictedProof, qualified: QualifiedFsaEvent): boolean =>
  (proof.planDigest === qualified.planDigest || proof.planDigest === qualified.legacyPlanDigest) &&
  samePaymentValue(proof.effect, qualified.effect);

function requalifyFsaRestrictedProof(proof: FsaRestrictedProof, current: D2SettlementSourceContext,
  payroll?: HouseholdBankEventContext): void {
  const clock = { asOf: current.asOf, dataCutoff: current.dataCutoff };
  const observed = qualifyFsaRestrictedEvent(proof.reference, { ...proof.context, ...clock }, payroll && { ...payroll, ...clock });
  if (!matchesFsaRestrictedProof(proof, observed)) fsaInvalid("Restricted FSA source changed at release");
}

function matchesFsaPlanHistory(funding: FsaPlanHistory["funding"], claims: FsaPlanHistory["claims"],
  actual: Pick<QualifiedFsaEvent, "postedFunding" | "settledClaims">): boolean {
  return funding.size === actual.postedFunding.length && claims.size === actual.settledClaims.length &&
    new Set(actual.postedFunding.map(row => row.contributionId)).size === funding.size &&
    new Set(actual.settledClaims.map(row => row.medicalProofId)).size === claims.size &&
    actual.postedFunding.every(row => samePaymentValue(funding.get(row.contributionId), row)) &&
    actual.settledClaims.every(row => samePaymentValue(claims.get(row.medicalProofId), row));
}

function matchesFsaPaidPrefix(paid: FsaPaidHistory | undefined, at: Instant,
  originals: QualifiedFsaEvent["paidOriginals"], includeAt: boolean,
  exactTimes?: QualifiedFsaEvent["paidTimes"]): boolean {
  const boundary = includeAt ? `${at}~` : at;
  const instants = exactTimes === undefined ? undefined : new Map(exactTimes.map(row => [row.expensePaymentId, row.occurredAt]));
  return (paid?.byTime.countBefore(boundary) ?? 0) === originals.length &&
    (instants === undefined || instants.size === exactTimes!.length && instants.size === originals.length) &&
    new Set(originals.map(row => row.expensePaymentId)).size === originals.length &&
    originals.every(row => {
      const archived = paid?.byId.get(row.expensePaymentId);
      return archived !== undefined && (includeAt ? archived.at <= at : archived.at < at) &&
        (instants === undefined || instants.get(row.expensePaymentId) === archived.at) && samePaymentValue(archived.original, row);
    });
}

function reconcileFsaPendingClaims(index: FsaRestrictedIndex, scope: string, prior: FsaPlanHistory | undefined,
  qualified: Pick<QualifiedFsaEvent, "pendingClaims" | "reservations" | "adjudicatedAt" | "approvalDigest">,
  effect?: FsaRestrictedEffect, opening?: FsaRestrictedProof): FsaPlanHistory["pendingClaims"] {
  const pending = new Map(qualified.pendingClaims.map(row => [row.medicalProofId, row]));
  const aliases = (row: QualifiedFsaEvent["pendingClaims"][number]) => new Set([
    row.medicalProofId, row.medicalReceiptId, row.claimId, ...(row.expensePaymentId === null ? [] : [row.expensePaymentId]),
  ]);
  if (pending.size !== qualified.pendingClaims.length) fsaInvalid("Duplicate pending FSA approval");
  for (const [id, before] of prior?.pendingClaims ?? []) {
    const after = pending.get(id);
    if (after) {
      if (!samePaymentValue({ ...before, expensePaymentId: after.expensePaymentId }, after) ||
          before.expensePaymentId !== null && before.expensePaymentId !== after.expensePaymentId)
        fsaInvalid("Pending FSA approval or lot allocation changed");
    } else {
      if (effect?.kind !== "reimbursement" || effect.medicalProofId !== id || effect.medicalReceiptId !== before.medicalReceiptId ||
          effect.claimId !== before.claimId || before.expensePaymentId !== null && effect.expensePaymentId !== before.expensePaymentId ||
          qualified.adjudicatedAt !== before.adjudicatedAt || qualified.approvalDigest !== before.approvalDigest ||
          !effect.current.equals(before.current) || !effect.prior.equals(before.prior))
        fsaInvalid("Pending FSA approval disappeared without its exact actual reimbursement");
      for (const alias of aliases(before)) index.pendingAliases.delete(alias);
    }
  }
  let current = restrictedZero, previous = restrictedZero;
  for (const row of pending.values()) {
    if (prior && !prior.pendingClaims.has(row.medicalProofId))
      fsaInvalid("New pending FSA approval requires an admitted adjudication event");
    if (aliases(row).size !== (row.expensePaymentId === null ? 3 : 4) ||
        !exactRestricted(row.current) || !exactRestricted(row.prior) || !row.current.plus(row.prior).isPositive() ||
        row.prior.isPositive() && (!opening || row.adjudicatedAt <= opening.context.eventAt.slice(0, 10)))
      fsaInvalid("Pending FSA approval requires actual available lots");
    current = current.plus(row.current);
    previous = previous.plus(row.prior);
    const owner = JSON.stringify([scope, row.medicalProofId]);
    for (const alias of aliases(row)) {
      const existing = index.pendingAliases.get(alias);
      if (!householdToken(alias) || index.aliases.has(alias) || existing !== undefined && existing !== owner)
        fsaInvalid("Pending FSA original or claim reused");
      index.pendingAliases.set(alias, owner);
    }
  }
  if (!current.equals(qualified.reservations?.current ?? restrictedZero) || !previous.equals(qualified.reservations?.prior ?? restrictedZero))
    fsaInvalid("Pending FSA approval amounts differ from reservations");
  return pending;
}

function admitFsaRestrictedEffect(state: AuthoritativeState, index: FsaRestrictedIndex, proof: FsaRestrictedProof,
  qualified: QualifiedFsaEvent): void {
  const { reference, context, effect } = proof;
  const scope = fsaScopeKey(reference.scope);
  const prior = index.plans.get(scope);
  const head = prior?.head;
  if (proof.version !== "fsa-restricted-proof/v1" || !matchesFsaRestrictedProof(proof, qualified) ||
      (head !== undefined && (prior?.planDigest !== qualified.planDigest ||
        head.context.eventAt > context.eventAt || head.effect.kind === "close")) ||
      (prior?.incomingClose !== undefined && prior.incomingClose.context.eventAt >= context.eventAt) ||
      proof.ordinal !== (head?.ordinal ?? -1) + 1 || proof.predecessor !== (head?.reference.eventId ?? null) ||
      (effect.kind === "open") !== (head === undefined)) fsaInvalid("FSA scope, plan, predecessor or closeout differs");

  const compact = qualified.compactHistory;
  if ((compact !== undefined) !== (reference.version === "fsa-restricted-original/v2") ||
      head && head.reference.version !== reference.version)
    fsaInvalid("FSA restricted history format cannot change within a plan year");
  // Adjacent-year compact admission requires an independently authenticated
  // successor prefix at the close instant, including current/prior allocation
  // history. The full-source year-chain port remains supported.
  if (compact && (qualified.openingTransfer || effect.kind === "close" && effect.transfer))
    fsaInvalid("Compact adjacent-year FSA transfer requires the supported successor prefix port");
  let compactElections: PersistentStringIndex<string> | undefined;
  let compactRows: PersistentStringIndex<string> | undefined;
  if (compact) {
    const preceding = head ? { eventId: head.reference.eventId, digest: head.reference.digest, ordinal: head.ordinal } : null;
    if (!samePaymentValue(compact.predecessor, preceding) || head && (head.reference.publisherId !== reference.publisherId ||
        prior?.compactCatalog?.id !== compact.catalogId || prior?.compactCatalog?.digest !== compact.catalogDigest))
      fsaInvalid("Independent compact FSA prefix or plan catalog differs from the canonical predecessor");
    compactElections = prior?.compactElections?.fork() ?? new PersistentStringIndex<string>();
    compactRows = prior?.compactRows?.fork() ?? new PersistentStringIndex<string>();
    if (compact.mode === "terminal") {
      if (compactRows.size !== compact.rows.length || new Set(compact.rows.map(row => row.id)).size !== compactRows.size ||
          compact.rows.some(row => compactRows!.get(row.id) !== row.digest))
        fsaInvalid("Terminal compact FSA source changed or omitted a committed original row");
    } else for (const row of compact.rows) {
      if (compactRows.has(row.id)) fsaInvalid("Compact FSA original row already admitted");
      compactRows.set(row.id, row.digest);
    }
    if (compact.election) {
      const owner = compactElections.get(compact.election.id);
      if (owner !== undefined && owner !== compact.election.ownerDigest) fsaInvalid("Compact FSA election changed owner or job");
      compactElections.set(compact.election.id, compact.election.ownerDigest);
    }
  }

  const funding = prior?.funding.fork() ?? new PersistentStringIndex<QualifiedFsaEvent["postedFunding"][number]>();
  const claims = prior?.claims.fork() ?? new PersistentStringIndex<QualifiedFsaEvent["settledClaims"][number]>();
  if (compact?.mode !== "append" && !matchesFsaPlanHistory(funding, claims, qualified))
    fsaInvalid("Original FSA history differs from actual payroll or settlements");
  const bankScope = fsaBankScopeKey(reference.scope);
  const paid = index.paidOriginals.get(bankScope);
  if (compact?.mode === "append" ?
      (paid?.byTime.countBefore(`${context.eventAt}~`) ?? 0) !== claims.size + qualified.paidOriginals.length ||
      qualified.paidOriginals.some(row => {
        const archived = paid?.byId.get(row.expensePaymentId);
        return !archived || archived.at > context.eventAt || (head && archived.at <= head.context.eventAt) ||
          qualified.paidTimes?.find(time => time.expensePaymentId === row.expensePaymentId)?.occurredAt !== archived.at ||
          !samePaymentValue(archived.original, row);
      }) : !matchesFsaPaidPrefix(paid, context.eventAt, qualified.paidOriginals, true, qualified.paidTimes))
    fsaInvalid("FSA source history does not reconcile the actual paid medical originals");

  const transfer = qualified.openingTransfer;
  if ((prior?.openingTransferId ?? index.transferDestinations.get(scope) ?? null) !== (transfer?.transferId ?? null))
    fsaInvalid("FSA event omitted or rebound the committed opening lot");
  const opening = transfer && index.transfers.get(transfer.transferId);
  if (transfer) {
    const { consumedProofIds, ...terms } = transfer;
    const from = index.plans.get(fsaScopeKey(transfer.from));
    if (!opening || opening.effect.kind !== "close" || opening.reference.version !== reference.version || !samePaymentValue(opening.effect.transfer, terms) ||
        fsaScopeKey(transfer.to) !== scope || opening.context.eventAt > context.eventAt || !from ||
        (compact?.mode === "append" ? consumedProofIds.length !== 0 :
          from.claims.size !== consumedProofIds.length || new Set(consumedProofIds).size !== consumedProofIds.length ||
          consumedProofIds.some(id => !from.claims.has(id))))
      fsaInvalid("FSA opening transfer requires its exact committed closeout");
  }

  const balance = prior?.balance ?? qualified.baseline;
  let expected: FsaRestrictedBalance = balance;
  const aliases: string[] = [];
  if (effect.kind === "open") {
    if (effect.transferId !== (transfer?.transferId ?? null) ||
        !balance.priorRemaining.equals(transfer?.amount ?? restrictedZero) ||
        !balance.currentRemaining.equals(balance.employeeElection.plus(balance.employerElection)) ||
        !balance.employeeFunded.isZero() || !balance.employerFunded.isZero())
      fsaInvalid("Opening FSA must use uniform entitlement and actual predecessor transfer");
    if (index.bankScopes.has(bankScope)) fsaInvalid("FSA plan-year already has an owner");
    index.bankScopes.set(bankScope, scope);
    if (transfer) aliases.push(JSON.stringify(["use-transfer", transfer.transferId]));
  } else if (effect.kind === "employee" || effect.kind === "employer") {
    if (funding.has(effect.contributionId) || !exactRestricted(effect.amount)) fsaInvalid("Duplicate or invalid FSA funding");
    if (effect.kind === "employee") {
      const posted = fsaPayrollContext(state, effect.postingRef);
      if (!posted || !qualified.payroll || !samePaymentValue(posted.archive.transaction, qualified.payroll.final) ||
          !samePaymentValue(posted.evidence.fsa, reference)) fsaInvalid("FSA salary reduction requires its actual composed paycheck");
      expected = { ...balance, employeeFunded: balance.employeeFunded.plus(effect.amount) };
    } else expected = { ...balance, employerFunded: balance.employerFunded.plus(effect.amount) };
    funding.set(effect.contributionId, { contributionId: effect.contributionId, postingRef: effect.postingRef, amount: effect.amount });
    aliases.push(...effect.aliases);
  } else if (effect.kind === "reimbursement") {
    const receipt = state.d2SettlementReceipts?.[effect.receiptId];
    if (receipt?.kind !== "fsa_paid_reimbursement" || !samePaymentValue(receipt.restrictedEvent, reference) ||
        !samePaymentValue(receipt.restrictedContext, context) || !receipt.amount.equals(effect.current.plus(effect.prior)) ||
        receipt.source.householdId !== reference.scope.householdId || receipt.source.personId !== reference.scope.personId ||
        receipt.source.planId !== reference.scope.planId || receipt.source.planYearId !== reference.scope.planYearId ||
        receipt.source.medicalReceiptId !== effect.medicalReceiptId || receipt.source.expensePaymentId !== effect.expensePaymentId ||
        receipt.claimId !== effect.claimId || receipt.settlementId !== effect.settlementId ||
        receipt.restrictedRequestDigest !== effect.requestDigest ||
        (effect.prior.isPositive() && (!opening || !qualified.adjudicatedAt ||
          qualified.adjudicatedAt <= opening.context.eventAt.slice(0, 10))) ||
        !matchD2PostedTransaction(state, receipt, "original") || !matchD2PostedTransaction(state, receipt, "settlement") ||
        claims.has(effect.medicalProofId)) return fsaInvalid("FSA consumption requires both actual BANK journals and a unique claim");
    expected = { ...balance, currentRemaining: balance.currentRemaining.minus(effect.current),
      priorRemaining: balance.priorRemaining.minus(effect.prior) };
    claims.set(effect.medicalProofId, { medicalProofId: effect.medicalProofId, settlementId: receipt.settlementId,
      amount: receipt.amount, current: effect.current, prior: effect.prior });
    aliases.push(...effect.aliases);
  } else if (effect.kind === "close") {
    if ((paid?.byId.size ?? 0) !== qualified.paidOriginals.length)
      fsaInvalid("FSA closeout requires the complete actual paid expense history");
    if (!balance.currentRemaining.plus(balance.priorRemaining).equals(effect.forfeiture.plus(effect.transfer?.amount ?? restrictedZero)))
      fsaInvalid("FSA disposition must exhaust the exact restricted balance");
    expected = { ...balance, currentRemaining: restrictedZero, priorRemaining: restrictedZero };
    if (effect.transfer) {
      const destination = fsaScopeKey(effect.transfer.to);
      if (index.transfers.has(effect.transfer.transferId) || index.transferDestinations.has(destination))
        fsaInvalid("FSA transfer identity or destination already used");
      const successor = index.plans.get(destination);
      const witness = qualified.successor;
      const successorPaid = index.paidOriginals.get(fsaBankScopeKey(effect.transfer.to));
      if (!witness || !matchesFsaPaidPrefix(successorPaid, context.eventAt, witness.paidOriginals, false, witness.paidTimes) ||
          (successorPaid?.byTime.countBefore(`${context.eventAt}~`) ?? 0) !== witness.paidOriginals.length)
        fsaInvalid("FSA carryover requires the exact successor paid prefix before actual close");
      if (successor) {
        if (!witness || witness.planDigest !== successor.planDigest ||
            successor.head.effect.kind === "close" || successor.head.context.eventAt >= context.eventAt ||
            successor.openingTransferId !== null || !successor.balance.priorRemaining.isZero() ||
            !matchesFsaPlanHistory(successor.funding, successor.claims, witness) ||
            !witness.reservations.prior.isZero() || !exactRestricted(witness.reservations.current) ||
            witness.reservations.current.compare(successor.balance.currentRemaining) > 0)
          fsaInvalid("FSA carryover requires the exact active successor history at actual close");
        if (successor.compactRows && (!compact?.successorRows || successor.compactRows.size !== compact.successorRows.length ||
            new Set(compact.successorRows.map(row => row.id)).size !== successor.compactRows.size ||
            compact.successorRows.some(row => successor.compactRows!.get(row.id) !== row.digest)))
          fsaInvalid("FSA carryover changed the compact successor original prefix");
        if ((successor.head.reference.version === "fsa-restricted-original/v2") !== (compact !== undefined))
          fsaInvalid("FSA carryover cannot mix compact and legacy original histories");
        index.plans.set(destination, { ...successor, openingTransferId: effect.transfer.transferId, incomingClose: proof,
          reservations: witness!.reservations,
          pendingClaims: reconcileFsaPendingClaims(index, destination, successor, witness!),
          balance: { ...successor.balance, priorRemaining: effect.transfer.amount } });
        aliases.push(JSON.stringify(["use-transfer", effect.transfer.transferId]));
      } else if (witness?.postedFunding.length || witness?.settledClaims.length || witness?.paidOriginals.length ||
          witness?.reservations.current.isPositive() || witness?.reservations.prior.isPositive()) {
        fsaInvalid("FSA successor has source history without an actual opening");
      }
      index.transferDestinations.set(destination, effect.transfer.transferId);
      index.transfers.set(effect.transfer.transferId, proof);
    }
  }
  if (Object.values(expected).some(amount => !exactRestricted(amount)) ||
      expected.employeeFunded.compare(expected.employeeElection) > 0 || expected.employerFunded.compare(expected.employerElection) > 0 ||
      !samePaymentValue(proof.balance, expected)) fsaInvalid("FSA restricted amounts do not reconcile");
  const reservations = qualified.reservations ?? { current: restrictedZero, prior: restrictedZero };
  if (!exactRestricted(reservations.current) || !exactRestricted(reservations.prior) ||
      reservations.current.compare(expected.currentRemaining) > 0 || reservations.prior.compare(expected.priorRemaining) > 0)
    fsaInvalid("FSA pending approvals exceed the actual unconsumed lots");
  const pendingClaims = reconcileFsaPendingClaims(index, scope, prior, qualified, effect, opening ?? undefined);
  for (const alias of new Set(aliases)) {
    if (!householdToken(alias) || index.aliases.has(alias) || index.pendingAliases.has(alias)) fsaInvalid("FSA authorization, original or claim reused");
    index.aliases.set(alias, fsaEventKey(reference));
  }
  index.plans.set(scope, { head: proof, balance: proof.balance, reservations, planDigest: qualified.planDigest,
    openingTransferId: transfer?.transferId ?? null, ...(prior?.incomingClose ? { incomingClose: prior.incomingClose } : {}),
    ...(compact && compactElections && compactRows ? {
      compactCatalog: { id: compact.catalogId, digest: compact.catalogDigest }, compactElections, compactRows,
    } : {}),
    funding, claims, pendingClaims });
}

function validateFsaRestrictedHistory(state: AuthoritativeState, dependenciesValidated = false): void {
  // Public materialization intentionally drops process-local indexes. Rebuild
  // the canonical posting and receipt dependencies before admitting lot history.
  if (!dependenciesValidated) {
    validateD2PostingHistory(state);
    validateD2SettlementReceipts(state);
  }
  const prior = fsaRestrictedIndexes.get(state);
  const records = checkpointIndex(state, "fsaRestrictedEvents");
  const recordDelta = records.changesSince(prior?.records ?? new PersistentStringIndex<object>());
  const changes = recordDelta.changes;
  if (state.fsaRestrictedEvents !== undefined) {
    try { executionStateIndexes.get(state)?.historyMeter?.({ fsaRestrictedHistoryEntriesChecked: changes.length,
      fsaRestrictedHistoryNodesVisited: recordDelta.visitedNodes }); }
    catch { /* Engineering observation cannot affect execution. */ }
  }
  const identities = (identityIndexes.get(state.identities)?.externalIdempotencyKeys ??
    new PersistentStringIndex(state.identities.externalIdempotencyKeys.map(id => [id, id] as const))).fork();
  const identityChanges = identities.changesSince(prior?.identities ?? new PersistentStringIndex()).changes
    .filter(change => change.key.startsWith(fsaCommitmentPrefix));
  const deposits = d2PostingHistories.get(state)?.fsaDeposits ?? new PersistentStringIndex<number>();
  const receipts = d2ReceiptHistories.get(state)?.fsaPlans ?? new PersistentStringIndex<PersistentStringIndex<D2FsaSettlementReceipt>>();
  const legacy = d2ReceiptHistories.get(state)?.legacyFsaPlans ?? new PersistentStringIndex<string>();
  const paidOriginals = d2PostingHistories.get(state)?.fsaPaidOriginals ?? new PersistentStringIndex<FsaPaidHistory>();
  const touched = new Set([
    ...deposits.changesSince(prior?.deposits ?? new PersistentStringIndex()).changes.map(change => change.key),
    ...receipts.changesSince(prior?.receipts ?? new PersistentStringIndex()).changes.map(change => change.key),
    ...paidOriginals.changesSince(prior?.paidOriginals ?? new PersistentStringIndex()).changes.map(change => change.key),
  ]);
  const verifyScope = (scope: string, history: FsaRestrictedIndex) => {
    if (legacy.has(scope) || (deposits.get(scope) ?? 0) !== (receipts.get(scope)?.size ?? 0))
      fsaInvalid("Restricted FSA scope has legacy or unmatched reimbursement history");
    const plan = history.plans.get(history.bankScopes.get(scope)!);
    const paid = paidOriginals.get(scope);
    const before = prior?.paidOriginals.get(scope);
    const priorScope = prior?.bankScopes.get(scope);
    const priorPlan = priorScope === undefined ? undefined : prior?.plans.get(priorScope);
    const priorHead = priorPlan?.head;
    if (plan && paid && paid.byId.changesSince(before?.byId ?? new PersistentStringIndex()).changes.some(change =>
      change.after && (plan.head.effect.kind === "close" && change.after.at > plan.head.context.eventAt ||
        priorHead && change.after.at <= priorHead.context.eventAt ||
        priorPlan?.incomingClose && change.after.at <= priorPlan.incomingClose.context.eventAt)))
      fsaInvalid("Paid medical posting conflicts with an already committed FSA event frontier");
  };
  if (changes.length === 0 && identityChanges.length === 0 && prior) {
    for (const scope of touched) if (prior.bankScopes.has(scope)) verifyScope(scope, prior);
    fsaRestrictedIndexes.set(state, { ...prior, identities, deposits, receipts, paidOriginals });
    return;
  }
  const index: FsaRestrictedIndex = { records, plans: prior?.plans.fork() ?? new PersistentStringIndex(),
    aliases: prior?.aliases.fork() ?? new PersistentStringIndex(), transfers: prior?.transfers.fork() ?? new PersistentStringIndex(),
    pendingAliases: prior?.pendingAliases.fork() ?? new PersistentStringIndex(),
    transferDestinations: prior?.transferDestinations.fork() ?? new PersistentStringIndex(),
    bankScopes: prior?.bankScopes.fork() ?? new PersistentStringIndex(),
    commitments: prior?.commitments.fork() ?? new PersistentStringIndex(), identities, deposits, receipts, paidOriginals };
  const pending = changes.map(({ key, before, after }) => {
    if (before !== undefined || after === undefined) return fsaInvalid("Restricted FSA history is append-only");
    const proof = after as FsaRestrictedProof;
    const commitment = fsaEventCommitment(proof);
    if (key !== fsaEventKey(proof.reference) || !identities.has(commitment) || index.commitments.has(commitment))
      return fsaInvalid("Missing restricted FSA event commitment");
    index.commitments.set(commitment, key);
    return proof;
  });
  // Replay predecessor dependencies, including an opening from a same-time
  // closeout. Ties in independent plans have no financial precedence.
  pending.sort((a, b) => a.context.eventAt.localeCompare(b.context.eventAt) || a.ordinal - b.ordinal);
  const deferred: FsaRestrictedProof[] = [];
  const admit = (proof: FsaRestrictedProof) => {
    const payroll = proof.effect.kind === "employee" ? fsaPayrollContext(state, proof.effect.postingRef)?.evidence.context : undefined;
    admitFsaRestrictedEffect(state, index, proof, qualifyFsaRestrictedEvent(proof.reference, proof.context, payroll));
    if (proof.effect.kind === "open") touched.add(fsaBankScopeKey(proof.reference.scope));
  };
  for (const proof of pending) {
    if (proof.effect.kind === "open" && proof.effect.transferId && !index.transfers.has(proof.effect.transferId) ||
        proof.ordinal !== (index.plans.get(fsaScopeKey(proof.reference.scope))?.head.ordinal ?? -1) + 1) deferred.push(proof);
    else admit(proof);
    for (let i = 0; i < deferred.length;) {
      const row = deferred[i]!;
      if (row.ordinal !== (index.plans.get(fsaScopeKey(row.reference.scope))?.head.ordinal ?? -1) + 1 ||
          row.effect.kind === "open" && row.effect.transferId && !index.transfers.has(row.effect.transferId)) { i++; continue; }
      deferred.splice(i, 1);
      admit(row);
      i = 0;
    }
  }
  if (deferred.length !== 0) fsaInvalid("Missing predecessor or committed FSA transfer");
  for (const change of identityChanges)
    if (change.after === undefined || !index.commitments.has(change.key)) fsaInvalid("Restricted FSA identity has no committed event");
  for (const scope of touched) if (index.bankScopes.has(scope)) verifyScope(scope, index);
  fsaRestrictedIndexes.set(state, index);
}

function appendFsaRestrictedEvent(state: AuthoritativeState, reference: FsaEventReference, context: FsaEventContext,
  qualified: QualifiedFsaEvent): FsaRestrictedProof {
  const prior = fsaRestrictedIndexes.get(state)?.plans.get(fsaScopeKey(reference.scope));
  const balance = prior?.balance ?? qualified.baseline;
  const { effect } = qualified;
  const next: FsaRestrictedBalance = effect.kind === "employee" ? { ...balance, employeeFunded: balance.employeeFunded.plus(effect.amount) }
    : effect.kind === "employer" ? { ...balance, employerFunded: balance.employerFunded.plus(effect.amount) }
    : effect.kind === "reimbursement" ? { ...balance, currentRemaining: balance.currentRemaining.minus(effect.current),
      priorRemaining: balance.priorRemaining.minus(effect.prior) }
    : effect.kind === "close" ? { ...balance, currentRemaining: restrictedZero, priorRemaining: restrictedZero } : balance;
  const proof = freezePayment<FsaRestrictedProof>({ version: "fsa-restricted-proof/v1", reference,
    context: { runId: context.runId, asOf: context.asOf, dataCutoff: context.dataCutoff, eventAt: context.eventAt },
    predecessor: prior?.head.reference.eventId ?? null, ordinal: (prior?.head.ordinal ?? -1) + 1, planDigest: qualified.planDigest,
    balance: next, effect });
  const records = state.fsaRestrictedEvents ?? indexedRecord(new PersistentStringIndex<FsaRestrictedProof>(), false, fsaRestrictedWrite, freezePayment).record;
  records[fsaEventKey(reference)] = proof;
  state.fsaRestrictedEvents = records;
  registerAuthoritativeIdentity(state.identities, "externalIdempotencyKeys", fsaEventCommitment(proof));
  return proof;
}

export function applyFsaRestrictedStateEventAtomically(state: AuthoritativeState, reference: FsaEventReference,
  context: FsaEventContext): FsaRestrictedProof {
  const qualified = qualifyFsaRestrictedEvent(reference, context);
  if (!["open", "employer", "close"].includes(qualified.effect.kind)) return fsaInvalid("Cash-linked FSA event requires its canonical journal writer");
  // The first restricted state-only event establishes the indexed execution
  // root on an isolated, validated candidate. Subsequent nested writers fork
  // that root; a failed admission never changes the caller's state.
  const cloned = cloneAuthoritativeState(state);
  const candidate = executionStateIndexes.has(cloned) ? cloned : forkIndexedExecutionState(cloned);
  const proof = appendFsaRestrictedEvent(candidate, reference, context, qualified);
  validateAuthoritativeState(candidate);
  requalifyFsaRestrictedProof(proof, context);
  commitCandidate(state, candidate);
  return proof;
}

export function authoritativeFsaRestrictedPlan(state: AuthoritativeState, scope: FsaEventReference["scope"]) {
  validateFsaRestrictedHistory(state);
  const plan = fsaRestrictedIndexes.get(state)?.plans.get(fsaScopeKey(scope));
  if (!plan) return undefined;
  const { balance, head, incomingClose, reservations } = plan;
  return { balance, reservations, context: head.context, effect: head.effect, head, incomingClose,
    unreserved: { current: balance.currentRemaining.minus(reservations.current), prior: balance.priorRemaining.minus(reservations.prior) } };
}

export function authoritativeFsaRestrictedEvent(state: AuthoritativeState, reference: FsaEventReference): FsaRestrictedProof | undefined {
  validateFsaRestrictedHistory(state);
  return state.fsaRestrictedEvents?.[fsaEventKey(reference)];
}

export function authoritativeFsaOpeningTransfer(state: AuthoritativeState, transferId: string) {
  validateFsaRestrictedHistory(state);
  const index = fsaRestrictedIndexes.get(state);
  const close = index?.transfers.get(transferId);
  if (close?.effect.kind !== "close" || !close.effect.transfer) return undefined;
  const transfer = close.effect.transfer;
  const from = index!.plans.get(fsaScopeKey(transfer.from))!;
  return freezePayment({ ...transfer, consumedProofIds: Array.from(from.claims.entries(), ([proofId]) => proofId) });
}

export const retirementDistributionSourceFingerprint = (source: RetirementDistributionRecord["source"]): string => paymentValue(source);
const retirementExact = (m: Money): boolean => m instanceof Money && m.currency.code === "USD" && m.amount.fitsScale(2) && !m.isNegative();
const retirementTransactions = new WeakMap<RetirementDistributionRecord, AccountingTransaction>();
export const retirementDistributionTransaction = (d: RetirementDistributionRecord): AccountingTransaction => {
  const existing = retirementTransactions.get(d);
  if (existing !== undefined) return existing;
  const transaction = createAccountingTransaction({ id: d.transactionId, type: "retirement_cash_transfer", date: d.effectiveAt, legs: [
    ...(d.netBank.isZero() ? [] : [createAccountingLeg({ type: "cash", posting: "debit", amount: d.netBank, accountId: d.destinationAccountId, cashFlowClass: "investing" })]),
    createAccountingLeg({ type: "cash", posting: "credit", amount: d.gross, accountId: d.sourceAccountId, cashFlowClass: "investing" }),
    ...(d.withholdingCredits ?? []).map(credit => benefitWithholdingLeg(credit.jurisdiction, String(d.taxYear), credit.amount)),
  ] });
  if (frozenPaymentValues.has(d)) retirementTransactions.set(d, transaction);
  return transaction;
};
const retirementTransaction = retirementDistributionTransaction;
// These are exact structural commitments. Reuse their bytes for immutable
// journal rows without carrying any publisher admission across observations.
const frozenRetirementKeys = new WeakMap<RetirementDistributionRecord, readonly IdempotencyKey[]>();
const retirementKeys = (d: RetirementDistributionRecord): readonly IdempotencyKey[] => {
  const existing = frozenRetirementKeys.get(d);
  if (existing !== undefined) return existing;
  const keys = [
    idempotencyKey("retirement-j1:record", paymentValue(d)),
    idempotencyKey("retirement-j1:operation", d.operationId),
    idempotencyKey("retirement-j1:withdrawal", d.withdrawalId),
    ...[d.authorizationId, d.source.sourceApprovalId, d.source.paymentApprovalId, ...d.allocations.map(a => a.approvalId),
      ...(d.withholdingCredits ?? []).map(credit => credit.authorizationId)]
      .map(id => idempotencyKey("retirement-j1:approval", id)),
    ...d.allocations.map(a => idempotencyKey("retirement-j1:allocation", a.allocationId)),
    ...(d.withholdingCredits ?? []).map(credit => idempotencyKey("retirement-j1:withholding", credit.instructionId)),
  ];
  if (frozenPaymentValues.has(d)) frozenRetirementKeys.set(d, keys);
  return keys;
};
const sameRetirementDistribution = (left: RetirementDistributionRecord | undefined, right: RetirementDistributionRecord): boolean =>
  left === right || paymentValue(left) === paymentValue(right);
const validateRetirementDistribution = (state: AuthoritativeState, key: string, d: RetirementDistributionRecord): void => {
  const s = d.source, source = state.accounts[d.sourceAccountId], bank = state.accounts[d.destinationAccountId];
  if ((d.nativeHousehold === undefined ? d.version !== "retirement-distribution/v1" : d.version !== "retirement-distribution/v2") || key !== d.transactionId || d.originalPostingProofId !== d.transactionId ||
      ![d.transactionId, d.operationId, d.withdrawalId, d.authorizationId, d.householdId, d.personId,
        d.sourceAccountId, d.destinationAccountId, s.sourceId, s.sourceVersion, s.ruleVersion, s.sourceApprovalId, s.paymentApprovalId]
        .every(v => typeof v === "string" && v.trim().length > 0) ||
      d.rmdSatisfaction !== "not_applied" || d.tax !== "incomplete" || d.distributionKind !== "ordinary_cash" ||
      !["traditional_ira", "sep_ira", "simple_ira", "workplace_plan"].includes(d.instrumentFamily) ||
      d.taxBucket !== "pretax" || d.beneficiaryId !== null ||
      ![d.gross, d.netBank, d.withholding].every(retirementExact) || !d.gross.isPositive() ||
      !d.netBank.plus(d.withholding).equals(d.gross) ||
      !Number.isSafeInteger(d.taxYear) || d.taxYear < 1001 || d.taxYear > 9997 || Number(d.effectiveAt.slice(0, 4)) !== d.taxYear ||
      s.householdId !== d.householdId || s.personId !== d.personId || s.publishedAt > s.knownAt || s.knownAt > d.effectiveAt ||
      d.sourceEvidenceFingerprint !== retirementDistributionSourceFingerprint(s) ||
      !Array.isArray(d.traceIds) || d.traceIds.length === 0 || new Set(d.traceIds).size !== d.traceIds.length ||
      d.traceIds.some(id => typeof id !== "string" || !id.trim()) || !Array.isArray(d.allocations) ||
      !source || source.id !== d.sourceAccountId || source.kind !== "retirement" || source.ownerId !== d.personId ||
      !bank || bank.id !== d.destinationAccountId || !["checking", "savings"].includes(bank.kind) || bank.ownerId !== (d.nativeHousehold ? d.householdId : d.personId) ||
      !retirementExact(source.cash) || !retirementExact(bank.cash)) d2Invalid("Invalid ordinary pretax retirement CASH distribution evidence");
  instant(d.effectiveAt); instant(s.publishedAt); instant(s.knownAt);
  if (d.withholdingCredits !== undefined) {
    const credits = d.withholdingCredits;
    if (!d.nativeHousehold || d.allocations.length !== 0 || !Array.isArray(credits) || credits.length === 0 ||
        new Set(credits.map(credit => credit.jurisdiction)).size !== credits.length ||
        credits.some(credit => ![credit.instructionId, credit.authorizationId, credit.jurisdiction, credit.destinationId].every(v => typeof v === "string" && v.trim().length > 0) ||
          credit.destinationId === d.sourceAccountId || credit.destinationId === d.destinationAccountId ||
          !retirementExact(credit.amount) || !credit.amount.isPositive()) ||
        !credits.reduce((sum, credit) => sum.plus(credit.amount), Money.zero(d.gross.currency)).equals(d.withholding))
      d2Invalid("Withholding credit must match the exact native ordinary cash distribution");
  } else if (!d.withholding.isZero()) d2Invalid("Retirement withholding requires its canonical credit instructions");
  if (d.nativeHousehold) {
    if (bank!.kind !== d.nativeHousehold.route?.accountKind) d2Invalid("Retirement destination BANK kind changed");
    qualifyNativePosting(retirementTransaction(d), d.nativeHousehold, "retirement", d.householdId, d.personId, d.destinationAccountId, "credit");
  }
  if (s.executionOrder !== undefined && (!s.executionOrder.sequenceId.trim() || !Number.isSafeInteger(s.executionOrder.position) || s.executionOrder.position < 0))
    d2Invalid("Retirement execution order must have a source sequence and nonnegative integer position");
  let total = Money.zero(d.gross.currency);
  for (const a of d.allocations) {
    const o = a.obligation;
    if (![a.allocationId, a.approvalId, a.obligationId, a.ruleVersion, a.sourceId, o.ruleSnapshotId].every(v => typeof v === "string" && !!v.trim()) ||
        !retirementExact(a.amount) || !retirementExact(o.required) || a.amount.compare(o.required) > 0 ||
        a.sourceAccountId !== d.sourceAccountId || o.accountId !== d.sourceAccountId || o.personId !== d.personId ||
        a.satisfiesRmdYear !== o.taxYear || !Number.isSafeInteger(o.taxYear) ||
        a.obligationId !== JSON.stringify([o.personId, o.taxYear, ["account", o.accountId], o.ruleSnapshotId]) ||
        typeof a.firstYear !== "boolean" || typeof a.deferred !== "boolean" ||
        (a.satisfiesRmdYear !== d.taxYear && !(a.firstYear && a.deferred && a.satisfiesRmdYear === d.taxYear - 1)))
      d2Invalid("Invalid structural allocation owner/account/year/obligation or amount");
    instant(a.deadline);
    total = total.plus(a.amount);
  }
  const keys = retirementKeys(d);
  if (total.compare(d.gross) > 0 || new Set(keys).size !== keys.length)
    d2Invalid("Allocation exceeds posted gross or reuses an approval/allocation identity");
};
const generatedRetirementRecords = new WeakSet<RetirementDistributionRecord>();
const retirementWrite = (_key: string, before: RetirementDistributionRecord | undefined, after: RetirementDistributionRecord | undefined): void => {
  if (before !== undefined && (after === undefined || paymentValue(before) !== paymentValue(after))) d2Invalid("Retirement journal is immutable");
  if (before === undefined && (after === undefined || !generatedRetirementRecords.has(after))) d2Invalid("Only the canonical writer can append retirement evidence");
};
const retirementIndex = (record: AuthoritativeState["retirementDistributionAllocations"]): PersistentStringIndex<object> =>
  (record === undefined ? undefined : indexedRecords.get(record)?.index)?.fork() ?? new PersistentStringIndex<object>(Object.entries(record ?? {}));
const cloneRetirementRecord = (record: Record<string, RetirementDistributionRecord>): Record<string, RetirementDistributionRecord> =>
  indexedRecord((indexedRecords.get(record)?.index as PersistentStringIndex<RetirementDistributionRecord> | undefined)?.fork()
    ?? new PersistentStringIndex(Object.entries(record).map(([key, value]) => [key, freezePayment(value)] as const)), false, retirementWrite).record;
interface RetirementHistory {
  readonly index: PersistentStringIndex<object>;
  readonly postings: PersistentStringIndex<object>;
  readonly consumed: PersistentStringIndex<string>;
  readonly sources: PersistentStringIndex<RetirementDistributionRecord>;
  readonly events: PersistentStringIndex<RetirementDistributionRecord>;
  readonly identities: AuthoritativeIdentityRegistry;
}
const retirementHistories = new WeakMap<AuthoritativeState, RetirementHistory>();
export const assertRetirementDistributionHistoryPreserved = (before: AuthoritativeState, after: AuthoritativeState): void => {
  for (const c of retirementIndex(after.retirementDistributionAllocations).changesSince(
    retirementHistories.get(before)?.index ?? retirementIndex(before.retirementDistributionAllocations)).changes)
    if (c.before !== undefined && (c.after === undefined || paymentValue(c.before) !== paymentValue(c.after))) d2Invalid("Retirement journal history changed");
};
export const retirementDistributionArchiveDelta = (state: AuthoritativeState, before: AuthoritativeState) => {
  const delta = retirementIndex(state.retirementDistributionAllocations).changesSince(retirementIndex(before.retirementDistributionAllocations)).changes;
  return { present: state.retirementDistributionAllocations !== undefined,
    set: Object.fromEntries(delta.flatMap(c => c.after === undefined ? [] : [[c.key, c.after]])),
    remove: delta.flatMap(c => c.after === undefined ? [c.key] : []) };
};
const retirementRecordPrefix = idempotencyKey("retirement-j1:record", "sentinel").slice(0, -"8:sentinel".length);
const validateRetirementDistributions = (state: AuthoritativeState): void => {
  // Most household forecasts contain no J1 journal or D2 posted proof. Still
  // reject orphaned commitment identities on both cold imports and indexed
  // execution states, without rebuilding/scanning the retirement history.
  if (state.retirementDistributionAllocations === undefined && state.d2PostedTransactions === undefined) {
    // Use the index owned by the *current* exposed identity array. A caller
    // replacing that array cannot keep an old registry index as false proof.
    const indexed = identityArrays.get(state.identities.externalIdempotencyKeys);
    if (indexed === undefined
      ? state.identities.externalIdempotencyKeys.some(id => id.startsWith(retirementRecordPrefix))
      : indexed.hasPrefix(retirementRecordPrefix)) d2Invalid("Retirement commitment orphaned from journal");
    return;
  }
  const previous = retirementHistories.get(state), index = retirementIndex(state.retirementDistributionAllocations);
  const postings = d2PostingIndex(state.d2PostedTransactions);
  const consumed = previous?.consumed.fork() ?? new PersistentStringIndex<string>();
  const sources = previous?.sources.fork() ?? new PersistentStringIndex<RetirementDistributionRecord>();
  const events = previous?.events.fork() ?? new PersistentStringIndex<RetirementDistributionRecord>();
  const check = (d: RetirementDistributionRecord): void => {
    const proof = state.d2PostedTransactions?.[d.originalPostingProofId];
    if (!proof || proof.registration.kind !== "retirement_cash_distribution" ||
        !sameRetirementDistribution(proof.registration.distribution, d) || paymentValue(proof.transaction) !== paymentValue(retirementTransaction(d)) ||
        !state.identities.postedTransactionIds.includes(d.transactionId) ||
        retirementKeys(d).some(id => !state.identities.externalIdempotencyKeys.includes(id))) d2Invalid("Retirement evidence lacks its original actual writer posting/commit inventory");
  };
  const delta = index.changesSince(previous?.index ?? new PersistentStringIndex<object>()).changes;
  for (const c of [...delta].sort((a, b) => {
    const left = state.retirementDistributionAllocations?.[a.key], right = state.retirementDistributionAllocations?.[b.key];
    return (left?.source.executionOrder?.position ?? 0) - (right?.source.executionOrder?.position ?? 0);
  })) {
    if (c.before !== undefined) {
      if (c.after === undefined || paymentValue(c.before) !== paymentValue(c.after)) d2Invalid("Retirement evidence cannot be rewritten or removed");
      continue;
    }
    const d = state.retirementDistributionAllocations![c.key]!;
    validateRetirementDistribution(state, c.key, d); check(d);
    for (const id of retirementKeys(d)) {
      if (consumed.has(id)) d2Invalid("Retirement approval/operation/allocation reused across transactions or years");
      consumed.set(id, c.key);
    }
    const prior = sources.get(d.sourceAccountId);
    if (prior && (prior.personId !== d.personId || prior.householdId !== d.householdId || prior.instrumentFamily !== d.instrumentFamily))
      d2Invalid("Retirement source ownership/family rebound");
    sources.set(d.sourceAccountId, d);
    for (const account of [d.sourceAccountId, d.destinationAccountId]) {
      const eventKey = JSON.stringify([account, d.effectiveAt]), priorEvent = events.get(eventKey);
      const order = d.source.executionOrder, priorOrder = priorEvent?.source.executionOrder;
      if (priorEvent && (!order || !priorOrder || order.sequenceId !== priorOrder.sequenceId || order.position <= priorOrder.position))
        d2Invalid("Same-instant retirement cash use needs independently qualified source order");
      events.set(eventKey, d);
    }
  }
  for (const c of postings.changesSince(previous?.postings ?? new PersistentStringIndex<object>()).changes) {
    const proof = state.d2PostedTransactions?.[accountingTransactionId(c.key)];
    if (proof?.registration.kind === "retirement_cash_distribution" &&
        !sameRetirementDistribution(state.retirementDistributionAllocations?.[c.key], proof.registration.distribution))
      d2Invalid("Actual retirement posting must preserve its same-candidate journal");
  }
  const priorIds = previous === undefined ? undefined : identityIndexes.get(previous.identities), ids = identityIndexes.get(state.identities);
  const checkCommitment = (id: string) => {
    if (id.startsWith(retirementRecordPrefix) && !consumed.has(id)) d2Invalid("Retirement commitment orphaned from journal");
  };
  if (priorIds && ids) {
    for (const c of ids.externalIdempotencyKeys.changesSince(priorIds.externalIdempotencyKeys).changes) {
      if (c.before !== undefined && c.after === undefined && consumed.has(c.key)) d2Invalid("Retirement commit inventory removed");
      if (c.after !== undefined) checkCommitment(c.after);
    }
  } else {
    if (previous && previous.identities !== state.identities) for (const [, value] of index.entries()) check(value as RetirementDistributionRecord);
    for (const id of state.identities.externalIdempotencyKeys) checkCommitment(id);
  }
  for (const key of indexedRecords.get(state.accounts)?.dirty ?? Object.keys(state.accounts)) {
    const d = sources.get(key), account = state.accounts[key];
    if (d && (!account || account.id !== d.sourceAccountId || account.kind !== "retirement" || account.ownerId !== d.personId || !retirementExact(account.cash)))
      d2Invalid("Committed retirement source removed or rebound");
  }
  retirementHistories.set(state, { index, postings, consumed, sources, events, identities: indexedIdentityRegistry(state.identities) });
};
const qualifyRetirement = (d: RetirementDistributionRecord, context: D2SettlementSourceContext): RetirementSourceObservation => {
  instant(context.asOf); instant(context.dataCutoff);
  const posted = d.nativeHousehold?.context;
  if (d.source.knownAt > context.dataCutoff || (posted !== undefined &&
      (posted.asOf > context.asOf || posted.dataCutoff > context.dataCutoff)))
    return { status: "incomplete", reason: "source_not_qualified" };
  const publisherId = d.nativeHousehold?.originals[0]?.original.publisherId;
  const authority = publisherId !== undefined ? retirementPublisherAuthorities.get(publisherId) ?? legacyRetirementSourceAuthority
    : historicalRawRetirementRoute?.matches(d.source) ? historicalRawRetirementRoute.authority : legacyRetirementSourceAuthority;
  if (!authority) return { status: "incomplete", reason: "source_unavailable" };
  const result = authority.qualify(d.source, context, posted);
  if (result.status === "qualified") {
    if (!samePaymentValue(result.distribution, d)) d2Invalid("Retirement evidence differs from independently qualified original source");
    if (d.nativeHousehold && authority.requiresNativeCashFrontier && result.cashFrontier === undefined)
      return { status: "incomplete", reason: "source_not_qualified" };
  }
  return result;
};
/** Restored cash truth is portable even when its source owner is unavailable.
 * Neither structural restoration nor requalification grants J1 RMD credit. */
export const requalifyRetirementDistributionHistory = (state: AuthoritativeState, context: D2SettlementSourceContext,
  requireObservedSource = false): void => {
  if (state.retirementDistributionAllocations === undefined) return;
  validateRetirementDistributions(state);
  observeRetirementDistributionSources(state, context, requireObservedSource);
};

/** Admission for an ordinary raw-custodian movement alongside already posted
 * native history. Only explicitly enrolled separate historical issuers qualify. */
export function admitsSeparateRetirementIssuer(record: RetirementDistributionRecord, selectedPublisherId: string): boolean {
  const publisherId = record.nativeHousehold?.originals[0]?.original.publisherId;
  const authority = publisherId === undefined ? undefined : retirementPublisherAuthorities.get(publisherId);
  return publisherId !== selectedPublisherId && authority !== undefined && authority.requiresNativeCashFrontier !== true &&
    record.distributionKind === "ordinary_cash" && record.allocations.length === 0;
}

const observeRetirementDistributionSources = (state: AuthoritativeState, context: D2SettlementSourceContext,
  requireObservedSource: boolean): void => {
  if (state.retirementDistributionAllocations === undefined) return;
  // Use the structural index validated by the caller. Publisher responses are
  // still fresh at every observation, including when the index did not change.
  for (const [, row] of retirementHistories.get(state)!.index.entries()) {
    const d = row as RetirementDistributionRecord;
    const result = qualifyRetirement(d, context);
    if (requireObservedSource && result.status === "incomplete") d2Invalid("Retirement original unavailable at outward observation");
    if (d.nativeHousehold) {
      if (result.status === "incomplete") d2Invalid("Native retirement original unavailable on replay");
      qualifyNativePosting(retirementTransaction(d), { ...d.nativeHousehold,
        context: { ...d.nativeHousehold.context, asOf: context.asOf, dataCutoff: context.dataCutoff } }, "retirement", d.householdId, d.personId,
        d.destinationAccountId, "credit");
    }
  }
};
const approvedRetirementRegistrations = new WeakSet<D2PostingRegistration>();
const assertRetirementCashFrontier = (state: AuthoritativeState, d: RetirementDistributionRecord,
  qualification: Extract<RetirementSourceObservation, { status: "qualified" }>): void => {
  if (!d.nativeHousehold) return;
  const frontier = qualification.cashFrontier;
  if (frontier === undefined) return;
  if (!state.accounts[d.sourceAccountId]!.cash.equals(frontier.sourceCashBefore) ||
      !state.accounts[d.destinationAccountId]!.cash.equals(frontier.bankCashBefore))
    failValidation({ severity: "error", code: "RETIREMENT_STALE_BALANCE", entityType: "retirement_cash_distribution",
      entityId: d.operationId, message: "Posting cash must match the independently confirmed retirement and BANK balances." });
};
export const applyRetirementDistributionAtomically = (state: AuthoritativeState, input: RetirementDistributionRecord,
  context: D2SettlementSourceContext): RetirementSourceQualification => {
  const d = freezePayment(input);
  validateRetirementDistribution(state, d.transactionId, d);
  const qualification = qualifyRetirement(d, context);
  if (qualification.status === "incomplete") return qualification;
  assertRetirementCashFrontier(state, d, qualification);
  const registration: D2PostingRegistration = { role: "original", kind: "retirement_cash_distribution", operationId: d.operationId,
    householdId: d.householdId, personId: d.personId, bankAccountId: d.destinationAccountId, distribution: d,
    ...(d.nativeHousehold === undefined ? {} : { nativeHousehold: d.nativeHousehold }) };
  const transaction = retirementTransaction(d);
  qualifyNativeRegistration(transaction, registration, context);
  if (d.nativeHousehold) approvedNativeRegistrations.add(registration);
  approvedRetirementRegistrations.add(registration);
  // All posting, journal and one-time inventories commit on this candidate.
  const opening = d.withholdingCredits === undefined ? state : cloneAuthoritativeState(state);
  for (const credit of d.withholdingCredits ?? [])
    ensureBenefitWithholdingPosition(opening, d.destinationAccountId, credit.jurisdiction, String(d.taxYear));
  const candidate = stageAccountingTransaction(opening, transaction, registration);
  const late = qualifyRetirement(d, context);
  if (late.status === "incomplete") return late;
  assertRetirementCashFrontier(state, d, late);
  qualifyNativeRegistration(transaction, registration, context);
  commitCandidate(state, candidate);
  return { status: "qualified", distribution: d };
};

const approvedEducationCashRegistrations = new WeakSet<D2PostingRegistration>();
const approvedEducationRothRegistrations = new WeakSet<D2PostingRegistration>();
const educationPostingKeys = ({ identity, event }: EducationCashPosting["selection"] | EducationRothPosting["selection"]["binding"]) => [
  idempotencyKey("education:operation", event.operationId), idempotencyKey("education:event", event.eventId),
  idempotencyKey("education:claim", event.claimId),
  idempotencyKey("education:cash-date", JSON.stringify([identity.sourceAccountId, event.effectiveAt])),
  idempotencyKey("education:destination-date", JSON.stringify([identity.destinationAccountId, event.effectiveAt])),
];
const educationCashTransaction = ({ selection: { event, identity }, gross, institution }: EducationCashPosting) => createAccountingTransaction({
  id: accountingTransactionId(event.operationId), date: instant(`${event.effectiveAt}T00:00:00.000Z`),
  type: institution === undefined ? "education_529_cash_distribution" : "education_529_institution_settlement",
  legs: [institution === undefined
    ? createAccountingLeg({ type: "cash", posting: "debit", accountId: domainId("account", identity.destinationAccountId), amount: gross, cashFlowClass: "investing" })
    : createAccountingLeg({ type: "liability", posting: "debit", entityId: domainId("liability", institution.liabilityId), amount: gross }),
  createAccountingLeg({ type: "cash", posting: "credit", accountId: domainId("account", identity.sourceAccountId), amount: gross,
    cashFlowClass: institution === undefined ? "investing" : "operating" })],
});
const educationSettlementId = (operationId: string): SettlementId => settlementId(`education-institution:${operationId}`);
function educationInstitutionClaim(state: AuthoritativeState, posting: EducationCashPosting) {
  const { institution, selection: { identity, event } } = posting;
  if (!institution) return d2Invalid("Education institution posting has no canonical payable source");
  const claim = state.obligations[institution.claimId], liability = state.liabilities[institution.liabilityId];
  if (event.kind !== "qualified_distribution" || !identity.tuition || !claim || claim.kind !== "obligation" || claim.category !== "expense_payable" ||
      claim.originatingRecognitionId !== institution.recognitionId || claim.economicOwnerId !== identity.ownerId ||
      claim.balanceEntityId !== institution.liabilityId || !liability || liability.id !== institution.liabilityId ||
      !claim.originalAmount.equals(institution.originallyBilled) || claim.recognizedAt > instant(`${event.effectiveAt}T00:00:00.000Z`) ||
      !state.identities.recognitionIds.includes(claim.originatingRecognitionId))
    return d2Invalid("Education institution settlement must address its exact previously recognized owned tuition payable");
  return { claim, liability };
}
const observeEducationCashPosting = (posting: EducationCashPosting, context: D2SettlementSourceContext): EducationCashObservation => {
  const fresh = educationCashAuthority?.(posting.selection, posting.run, context);
  if (!fresh || !samePaymentValue(posting, fresh.posting)) return d2Invalid("Education distribution original is unavailable or changed");
  return fresh;
};

type EducationPlanIdentity = Pick<EducationCashPosting["selection"]["identity"],
  "householdId" | "ownerId" | "beneficiaryId" | "planId" | "providerId" | "sourceAccountId" | "planAccountId"> & {
    readonly holdingId?: string;
  };

function sharesEducationPlan(prior: EducationPlanIdentity, current: EducationPlanIdentity): boolean {
  // An original may rename the plan or switch the reported account role. The
  // canonical accounts and holding still identify an already used plan.
  return prior.sourceAccountId === current.sourceAccountId || prior.planAccountId === current.planAccountId ||
    prior.sourceAccountId === current.planAccountId || prior.planAccountId === current.sourceAccountId ||
    (prior.holdingId !== undefined && prior.holdingId === current.holdingId) ||
    (prior.householdId === current.householdId && prior.planId === current.planId);
}

function assertEducationPlanContinuity(prior: EducationPlanIdentity, current: EducationPlanIdentity): void {
  if (prior.householdId !== current.householdId || prior.ownerId !== current.ownerId || prior.beneficiaryId !== current.beneficiaryId ||
      prior.planId !== current.planId || prior.providerId !== current.providerId || prior.sourceAccountId !== current.sourceAccountId ||
      prior.planAccountId !== current.planAccountId ||
      (prior.holdingId !== undefined && current.holdingId !== undefined && prior.holdingId !== current.holdingId))
    failValidation({ severity: "error", code: "EDUCATION_PLAN_CONTINUITY_UNSUPPORTED", entityType: "education_529",
      entityId: current.planAccountId, message: "The movement requires authenticated continuity for the committed plan, accounts, holding and beneficiary." });
}

function checkEducationCashOpening(state: AuthoritativeState, observation: EducationCashObservation): void {
  const { posting, priorDistributions, priorExpenseUses, priorRothTransfers } = observation;
  const { selection: { identity: i }, gross } = posting;
  const source = state.accounts[i.sourceAccountId], plan = state.accounts[i.planAccountId], bank = state.accounts[i.destinationAccountId];
  if (!source || !plan || source.kind !== "other" || plan.kind !== "other" || source.ownerId !== i.ownerId || plan.ownerId !== i.ownerId ||
      !source.cash.equals(posting.sourceCashBefore) || source.cash.compare(gross) < 0)
    return d2Invalid("Education distribution requires its exact owned plan cash frontier");
  if (posting.institution === undefined) {
    if (!bank || bank.ownerId !== i.ownerId || !["checking", "savings"].includes(bank.kind) || !posting.bankCashBefore || !bank.cash.equals(posting.bankCashBefore))
      return d2Invalid("Education distribution requires its exact owned BANK cash frontier");
  } else {
    const { claim, liability } = educationInstitutionClaim(state, posting);
    if (posting.bankCashBefore !== undefined || !claim.outstandingAmount.equals(posting.institution.outstandingBefore) ||
        claim.outstandingAmount.compare(gross) < 0 || liability.balance.compare(claim.outstandingAmount) < 0)
      return d2Invalid("Education institution payable frontier differs from its independent original");
  }
  const positions = Object.values(state.positions).filter(position => position.accountId === source.id || position.accountId === plan.id);
  const cash = source === plan ? source.cash : source.cash.plus(plan.cash);
  const value = positions.reduce((total, position) => total.plus(position.carryingValue), cash);
  if (!value.equals(posting.planValueBefore)) d2Invalid("Education plan carrying value differs from the original");
  const byOperation = new Map(priorDistributions.map(row => [row.operationId, row]));
  const rothByOperation = new Map(priorRothTransfers?.map(row => [row.operationId, row]));
  const expenseUses = new Map(priorExpenseUses.map(row => [row.operationId, row]));
  for (const proof of Object.values(state.d2PostedTransactions ?? {})) {
    if (proof.registration.kind === "education_529_roth") {
      const prior = proof.registration.education, { identity, event } = prior.selection.binding;
      if (!sharesEducationPlan(identity, i)) continue;
      assertEducationPlanContinuity(identity, i);
      const original = rothByOperation.get(event.operationId);
      if (!original || original.claimId !== event.claimId ||
          original.destinationAccountId !== identity.destinationAccountId || original.effectiveAt !== event.effectiveAt ||
          !original.gross.equals(prior.gross) || !original.basisRecovered.equals(prior.basisRecovered))
        d2Invalid("Education plan history omits or changes a committed trustee Roth transfer");
      continue;
    }
    if (proof.registration.kind !== "education_529_cash") continue;
    const prior = proof.registration.education, { identity, event } = prior.selection;
    if (sharesEducationPlan(identity, i)) {
      assertEducationPlanContinuity(identity, i);
      const original = byOperation.get(event.operationId);
      if (!original || original.claimId !== event.claimId || original.effectiveAt !== event.effectiveAt || original.kind !== event.kind ||
          original.paidExpenseId !== (identity.tuition?.paidExpenseId ?? null) || !original.gross.equals(prior.gross) ||
          !original.basisRecovered.equals(prior.basisRecovered))
        d2Invalid("Education distribution history omits or changes a committed plan use");
    }
    if (identity.householdId === i.householdId && i.tuition && identity.tuition && (i.tuition.paidExpenseId === identity.tuition.paidExpenseId ||
        i.tuition.economicExpenseId === identity.tuition.economicExpenseId)) {
      const original = expenseUses.get(event.operationId);
      if (!original || original.claimId !== event.claimId || original.state !== "posted" || !original.amount.equals(prior.gross) ||
          original.paidExpenseId !== identity.tuition.paidExpenseId || original.economicExpenseId !== identity.tuition.economicExpenseId)
        d2Invalid("Education expense inventory omits or changes a committed reimbursement");
    }
  }
}

/** The same candidate owns plan funding, recipient settlement, basis and usage. */
export function applyEducationCashAtomically(state: AuthoritativeState, selection: EducationCashPosting["selection"],
  context: RunContext): AccountingTransaction {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const run = freezePayment({ runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd });
  const observation = educationCashAuthority?.(freezePayment(selection), run, run) ?? d2Invalid("Education distribution requires independent originals");
  const education = freezePayment(observation.posting);
  checkEducationCashOpening(state, observation);
  const { identity, event } = education.selection;
  const r: D2PostingRegistration = { kind: "education_529_cash", role: "original", operationId: event.operationId,
    householdId: domainId("household", identity.householdId), personId: domainId("person", identity.ownerId),
    bankAccountId: domainId("account", education.institution === undefined ? identity.destinationAccountId : identity.sourceAccountId), education };
  const tx = educationCashTransaction(education);
  const opening = cloneAuthoritativeState(state);
  if (education.institution !== undefined) {
    const { claim } = educationInstitutionClaim(state, education);
    const id = educationSettlementId(event.operationId), accountId = domainId("account", identity.sourceAccountId);
    const policy = createFundingPolicy({ id: fundingPolicyId(id), orderedSources: [{ kind: "cash_account", accountId }],
      allowPartial: false, insufficientFundsBehavior: "unfunded" });
    const proposal = createSettlementProposal({ id: settlementProposalId(id), claimId: claim.id, requestedAmount: education.gross,
      requestedAt: tx.date, fundingPolicyId: policy.id }, claim);
    const funding = resolveFunding(proposal, claim, policy, { [accountId]: opening.accounts[accountId]!.cash }, tx.date);
    if (!isAcceptedFundingResolution(funding)) return d2Invalid("Education institution settlement requires available owned plan cash");
    const settlement = createSettlement({ id, settledAt: tx.date }, funding, claim, opening.identities.settlementIds);
    opening.obligations[claim.id] = applySettlement(claim, settlement);
    registerAuthoritativeIdentity(opening.identities, "settlementIds", id);
  }
  for (const key of educationPostingKeys(education.selection)) registerAuthoritativeIdentity(opening.identities, "externalIdempotencyKeys", key);
  approvedEducationCashRegistrations.add(r);
  const candidate = stageAccountingTransaction(opening, tx, r);
  checkEducationCashOpening(state, observeEducationCashPosting(education, run));
  commitCandidate(state, candidate);
  return tx;
}

function validateEducationCashPosting(state: AuthoritativeState, proof: D2PostedTransactionProof,
  r: Extract<D2PostingRegistration, { kind: "education_529_cash" }>): void {
  const posting = r.education, { identity: i, event } = posting.selection;
  const bank = state.accounts[i.destinationAccountId], source = state.accounts[i.sourceAccountId], plan = state.accounts[i.planAccountId];
  if (r.nativeHousehold !== undefined || r.role !== "original" || r.operationId !== event.operationId || r.householdId !== i.householdId ||
      r.personId !== i.ownerId || !source || !plan ||
      source.ownerId !== i.ownerId || plan.ownerId !== i.ownerId || source.kind !== "other" || plan.kind !== "other" ||
      !proof.transaction.legs.every(leg => leg.amount.currency.equals(source.cash.currency)) ||
      !samePaymentValue(educationCashTransaction(posting), proof.transaction)) d2Invalid("Education distribution journal differs from its source-bound effect");
  if (posting.institution === undefined) {
    if (r.bankAccountId !== i.destinationAccountId || !bank || bank.ownerId !== i.ownerId || !["checking", "savings"].includes(bank.kind) ||
        !bank.cash.currency.equals(posting.gross.currency)) d2Invalid("Education distribution differs from the admitted BANK route");
  } else {
    const { claim } = educationInstitutionClaim(state, posting);
    const id = educationSettlementId(event.operationId);
    if (r.bankAccountId !== i.sourceAccountId || !claim.settlementIds.includes(id) || !state.identities.settlementIds.includes(id) ||
        claim.outstandingAmount.compare(posting.institution.outstandingBefore.minus(posting.gross)) > 0)
      d2Invalid("Education institution journal lacks its canonical paid tuition settlement");
  }
}

const educationRothTransaction = ({ selection: { binding: { identity, event } }, gross }: EducationRothPosting) => createAccountingTransaction({
  id: accountingTransactionId(event.operationId), date: instant(`${event.effectiveAt}T00:00:00.000Z`), type: "education_529_roth_trustee_transfer",
  legs: [createAccountingLeg({ type: "cash", posting: "debit", accountId: domainId("account", identity.destinationAccountId), amount: gross, cashFlowClass: "investing" }),
    createAccountingLeg({ type: "cash", posting: "credit", accountId: domainId("account", identity.sourceAccountId), amount: gross, cashFlowClass: "investing" })],
});
const observeEducationRothPosting = (posting: EducationRothPosting, context: D2SettlementSourceContext): EducationRothObservation => {
  const fresh = educationRothAuthority?.(posting.selection, posting.run, context);
  if (!fresh || !samePaymentValue(posting, fresh.posting)) return d2Invalid("529 Roth trustee transfer original is unavailable or changed");
  return fresh;
};
const iraSharedBucket = (personId: string, year: number): string => `person:${personId}:ira_shared:${year}`;
const educationRothContribution = (posting: EducationRothPosting): ContributionState => {
  const { binding: { identity: i, event } } = posting.selection;
  const { annual, compensation, gross } = posting;
  const annualLimit = annual.maximum.compare(compensation.maximum) <= 0 ? annual.maximum : compensation.maximum;
  return { id: event.operationId, at: instant(`${event.effectiveAt}T00:00:00.000Z`), personId: i.beneficiaryId,
    accountId: i.destinationAccountId, character: "education_529_roth_transfer", amount: gross,
    buckets: [{ identity: iraSharedBucket(i.beneficiaryId, event.taxYear), amount: gross, annualLimit, usedBefore: annual.used,
      remainingBefore: annualLimit.minus(annual.used), ruleIds: [annual.ruleSnapshotId] },
    { identity: `person:${i.beneficiaryId}:ira_compensation:${event.taxYear}`, amount: gross, annualLimit: compensation.maximum,
      usedBefore: compensation.used, remainingBefore: compensation.maximum.minus(compensation.used), ruleIds: [compensation.ruleSnapshotId] }] };
};

function checkEducationRothOpening(state: AuthoritativeState, observation: EducationRothObservation): void {
  const { posting, usage, priorDistributions } = observation;
  const { selection: { binding: { identity: i, event } }, gross } = posting;
  const source = state.accounts[i.sourceAccountId], plan = state.accounts[i.planAccountId], roth = state.accounts[i.destinationAccountId];
  const holding = state.positions[i.holdingId];
  if (!source || !plan || !roth || source.kind !== "other" || plan.kind !== "other" || roth.kind !== "retirement" ||
      source.ownerId !== i.ownerId || plan.ownerId !== i.ownerId || roth.ownerId !== i.beneficiaryId ||
      !holding || holding.accountId !== plan.id || !source.cash.equals(posting.sourceCashBefore) || source.cash.compare(gross) < 0 ||
      !roth.cash.currency.equals(gross.currency)) return d2Invalid("529 Roth transfer requires the original owned plan and beneficiary Roth cash accounts");
  const cash = source === plan ? source.cash : source.cash.plus(plan.cash);
  const planValue = Object.values(state.positions).filter(position => position.accountId === source.id || position.accountId === plan.id)
    .reduce((total, position) => total.plus(position.carryingValue), cash);
  if (!planValue.equals(posting.planValueBefore)) d2Invalid("529 Roth transfer plan value differs from the original");
  const committed = new Map(usage.map(row => [row.operationId, row]));
  const distributions = new Map(priorDistributions.map(row => [row.operationId, row]));
  for (const { registration: r } of Object.values(state.d2PostedTransactions ?? {})) {
    if (r.kind === "education_529_roth") {
      const prior = r.education, { identity, event: priorEvent } = prior.selection.binding;
      const sharedPlan = sharesEducationPlan(identity, i);
      if (sharedPlan) assertEducationPlanContinuity(identity, i);
      if (!sharedPlan && (r.personId !== i.beneficiaryId || r.householdId !== i.householdId)) continue;
      const original = committed.get(r.operationId);
      if (!original || original.kind !== "529_roth_transfer" || original.state !== "posted" || original.ownerId !== identity.ownerId ||
          original.beneficiaryId !== identity.beneficiaryId || original.planId !== identity.planId || original.providerId !== identity.providerId ||
          original.destinationAccountId !== identity.destinationAccountId || original.effectiveAt !== priorEvent.effectiveAt ||
          original.taxYear !== priorEvent.taxYear || original.claimId !== priorEvent.claimId ||
          !original.basis.equals(prior.basisRecovered) || !original.amount.equals(prior.gross))
        d2Invalid("529 Roth beneficiary history omits or changes a committed transfer");
    } else if (r.kind === "education_529_cash") {
      const prior = r.education, { identity, event: priorEvent } = prior.selection;
      if (!sharesEducationPlan(identity, i)) continue;
      assertEducationPlanContinuity(identity, i);
      const original = distributions.get(r.operationId);
      if (!original || original.claimId !== priorEvent.claimId ||
          original.effectiveAt !== priorEvent.effectiveAt || original.kind !== priorEvent.kind ||
          original.paidExpenseId !== (identity.tuition?.paidExpenseId ?? null) || !original.gross.equals(prior.gross) ||
          !original.basisRecovered.equals(prior.basisRecovered)) d2Invalid("529 plan history omits or changes a committed distribution");
    }
  }
  const scope = iraSharedBucket(i.beneficiaryId, event.taxYear);
  const canonical = Object.values(state.contributions ?? {}).filter(entry => entry.buckets.some(bucket => bucket.identity === scope));
  const current = usage.filter(row => row.beneficiaryId === i.beneficiaryId && row.taxYear === event.taxYear);
  const byOperation = new Map(current.map(row => [row.operationId, row]));
  const annualLimit = educationRothContribution(posting).buckets[0]!.annualLimit;
  const consuming = canonical.filter(entry => entry.buckets.some(bucket => bucket.identity === scope && bucket.amount.isPositive()));
  if (canonical.some(entry => entry.buckets.some(bucket => bucket.identity === scope && !bucket.annualLimit.equals(annualLimit))) ||
      consuming.length !== current.length || current.length !== byOperation.size || consuming.some(entry => {
    const actual = byOperation.get(entry.id), bucket = entry.buckets.find(row => row.identity === scope)!;
    return !actual || actual.state !== "posted" || entry.personId !== i.beneficiaryId || entry.accountId !== actual.destinationAccountId ||
      entry.at.slice(0, 10) !== actual.effectiveAt || !bucket.amount.equals(actual.amount) ||
      (actual.kind === "529_roth_transfer" ? entry.character !== "education_529_roth_transfer" : !["traditional_ira", "roth_ira"].includes(entry.character));
  })) d2Invalid("529 Roth transfer requires complete matching original and canonical person/year IRA usage");
}

export function applyEducationRothAtomically(state: AuthoritativeState, selection: EducationRothPosting["selection"], context: RunContext): AccountingTransaction {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const run = freezePayment({ runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd });
  const observation = educationRothAuthority?.(freezePayment(selection), run, run) ?? d2Invalid("529 Roth transfer requires independent original and capacity ports");
  const education = freezePayment(observation.posting);
  checkEducationRothOpening(state, observation);
  const { identity, event } = education.selection.binding;
  const r: D2PostingRegistration = { kind: "education_529_roth", role: "original", operationId: event.operationId,
    householdId: domainId("household", identity.householdId), personId: domainId("person", identity.beneficiaryId),
    bankAccountId: domainId("account", identity.destinationAccountId), education };
  const tx = educationRothTransaction(education);
  const opening = cloneAuthoritativeState(state), contribution = freezePayment(educationRothContribution(education));
  if (opening.contributions?.[contribution.id] !== undefined) d2Invalid("Duplicate 529 Roth contribution identity");
  opening.contributions = { ...opening.contributions, [contribution.id]: contribution };
  for (const key of educationPostingKeys(education.selection.binding)) registerAuthoritativeIdentity(opening.identities, "externalIdempotencyKeys", key);
  approvedEducationRothRegistrations.add(r);
  const candidate = stageAccountingTransaction(opening, tx, r);
  checkEducationRothOpening(state, observeEducationRothPosting(education, run));
  commitCandidate(state, candidate);
  return tx;
}

function validateEducationRothPosting(state: AuthoritativeState, proof: D2PostedTransactionProof,
  r: Extract<D2PostingRegistration, { readonly kind: "education_529_roth" }>): void {
  const { identity: i, event } = r.education.selection.binding;
  const source = state.accounts[i.sourceAccountId], plan = state.accounts[i.planAccountId], roth = state.accounts[i.destinationAccountId];
  if (r.nativeHousehold !== undefined || r.role !== "original" || r.operationId !== event.operationId || r.householdId !== i.householdId ||
      r.personId !== i.beneficiaryId || r.bankAccountId !== i.destinationAccountId || source?.ownerId !== i.ownerId ||
      plan?.ownerId !== i.ownerId || source.kind !== "other" || plan.kind !== "other" || roth?.ownerId !== i.beneficiaryId || roth.kind !== "retirement" ||
      state.positions[i.holdingId]?.accountId !== i.planAccountId || !samePaymentValue(educationRothTransaction(r.education), proof.transaction) ||
      !samePaymentValue(educationRothContribution(r.education), state.contributions?.[event.operationId]))
    d2Invalid("529 Roth transfer journal and capacity usage differ from their source-bound effect");
}

const approvedWorkplaceCashRegistrations = new WeakSet<D2PostingRegistration>();
const workplaceCashKeys = (posting: WorkplaceCashPosting) => [
  idempotencyKey("workplace:operation", posting.selection.operationId), idempotencyKey("workplace:claim", posting.claimId),
  idempotencyKey("workplace:authorization", posting.authorizationId), idempotencyKey("workplace:funding", posting.fundingSourceReferenceId),
];
const workplaceCashTransaction = ({ selection, amount }: WorkplaceCashPosting) => createAccountingTransaction({
  id: accountingTransactionId(selection.operationId), type: "employer_retirement_cash_contribution", date: instant(`${selection.effectiveAt}T00:00:00.000Z`),
  legs: [createAccountingLeg({ type: "cash", posting: "debit", amount, cashFlowClass: "investing", accountId: domainId("account", selection.destinationAccountId) }),
    createAccountingLeg({ type: "income", posting: "credit", amount })],
});
const workplaceCashContribution = (posting: WorkplaceCashPosting): ContributionState => {
  const { selection, scopes, amount } = posting;
  return { id: selection.operationId, at: instant(`${selection.effectiveAt}T00:00:00.000Z`), personId: selection.personId,
    accountId: selection.destinationAccountId, character: `workplace_original_${posting.payroll === undefined ? "employer" : "employee"}_${posting.taxBucket}`, amount,
    buckets: scopes.map(scope => ({ identity: scope.identity, amount, annualLimit: scope.limit, ruleIds: [scope.ruleSnapshotId],
      usedBefore: scope.prior, remainingBefore: scope.limit.minus(scope.prior) })) };
};
const observeWorkplaceCashPosting = (posting: WorkplaceCashPosting, tx: AccountingTransaction, context: D2SettlementSourceContext): WorkplaceCashObservation => {
  const fresh = workplaceCashAuthority?.(posting.selection, posting.run, context);
  if (!fresh || !samePaymentValue(posting, fresh.posting) || !samePaymentValue(tx, fresh.payrollTransaction ?? workplaceCashTransaction(posting)))
    return d2Invalid("Workplace contribution original is unavailable or changed");
  return fresh;
};

function checkWorkplaceCashOpening(state: AuthoritativeState, { posting, usages, payrollTransaction }: WorkplaceCashObservation): void {
  const { selection, scopes } = posting;
  const account = state.accounts[selection.destinationAccountId];
  if (!account || account.kind !== "retirement" || account.ownerId !== selection.personId ||
      !account.cash.equals(posting.destinationCashBefore) || state.accounts[posting.sourceAccountId] !== undefined)
    d2Invalid("Workplace contribution requires its exact owned destination and an external employer source");
  if (posting.payroll !== undefined) {
    const { bankAccountId, bankOwnerId, bankKind, bankCashBefore, positionId } = posting.payroll;
    const bank = state.accounts[bankAccountId], position = state.positions[positionId];
    const allocation = payrollTransaction?.legs.find(leg => leg.type === "asset" && leg.entityId === positionId);
    if (!bank || bank.ownerId !== bankOwnerId || bank.kind !== bankKind || !bank.cash.equals(bankCashBefore) ||
        !position || position.accountId !== account?.id || !allocation || allocation.type !== "asset" || !allocation.quantity ||
        !position.quantity.unit.equals(allocation.quantity.unit) || !position.price.times(allocation.quantity.amount).equals(posting.amount))
      d2Invalid("Signed paycheck allocation must match its exact BANK and owned position frontier");
  }
  const committed = Object.values(state.contributions ?? {});
  const workplaceByOperation = new Map(Object.values(state.d2PostedTransactions ?? {}).flatMap(({ registration }) =>
    registration.kind === "workplace_cash_original" ? [[registration.operationId, registration.workplace] as const] : []));
  for (const scope of scopes) {
    const independent = usages.filter(row => row.capacityKeys.includes(scope.sourceKey));
    const known = new Map(independent.map(row => [row.operationId, row]));
    const scoped = committed.flatMap(entry => entry.buckets.filter(bucket => bucket.identity === scope.identity).map(bucket => ({ entry, bucket })));
    const local = scoped.filter(({ bucket }) => bucket.amount.isPositive());
    if (scoped.some(({ bucket }) => !bucket.annualLimit.equals(scope.limit)) || local.length !== known.size || local.some(({ entry, bucket }) => {
      const original = known.get(entry.id), prior = workplaceByOperation.get(entry.id);
      const entryDate = entry.at.slice(0, 10);
      return !original || entry.personId !== selection.personId || original.personId !== entry.personId ||
        (entry.source === "opening" ? original.effectiveAt > entryDate : original.effectiveAt !== entryDate) ||
        !original.amount.equals(bucket.amount) ||
        (prior === undefined
          ? (["traditional_401k", "roth_401k", "employer_401k", "after_tax_401k"].includes(entry.character) && original.family !== "401k")
          : original.family !== prior.selection.family || original.sponsorId !== prior.sponsorId ||
            original.claimId !== prior.claimId || original.sourceReferenceId !== prior.fundingSourceReferenceId ||
            original.fundingPublisherId === undefined ||
            !prior.selection.pins.some(pin => pin.role === "funding" && pin.publisherId === original.fundingPublisherId) ||
            !prior.scopes.some(used => used.sourceKey === scope.sourceKey && used.identity === scope.identity));
    }) ||
      !local.reduce((sum, { bucket }) => sum.plus(bucket.amount), Money.zero(posting.amount.currency)).equals(scope.prior))
      d2Invalid("Workplace contribution requires complete matching original and canonical annual scope usage");
  }
}

export function applyWorkplaceCashAtomically(state: AuthoritativeState, selection: WorkplaceCashPosting["selection"], context: RunContext): AccountingTransaction {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const run = freezePayment({ runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd });
  const observation = workplaceCashAuthority?.(freezePayment(selection), run, run) ?? d2Invalid("Workplace contribution requires independent plan, funding, legal and history originals");
  const workplace = freezePayment(observation.posting);
  checkWorkplaceCashOpening(state, observation);
  const contribution = freezePayment(workplaceCashContribution(workplace));
  const r: D2PostingRegistration = { kind: "workplace_cash_original", role: "original", operationId: selection.operationId,
    householdId: domainId("household", selection.householdId), personId: domainId("person", selection.personId),
    bankAccountId: workplace.payroll?.bankAccountId ?? domainId("account", selection.destinationAccountId), workplace };
  const tx = observation.payrollTransaction ?? workplaceCashTransaction(workplace), opening = cloneAuthoritativeState(state);
  if (opening.contributions?.[contribution.id] !== undefined) d2Invalid("Duplicate workplace contribution identity");
  opening.contributions = { ...opening.contributions, [contribution.id]: contribution };
  if (workplace.payroll !== undefined) for (const credit of workplace.payroll.withholding)
    ensureBenefitWithholdingPosition(opening, workplace.payroll.bankAccountId, credit.jurisdiction, selection.effectiveAt.slice(0, 4));
  for (const key of workplaceCashKeys(workplace)) registerAuthoritativeIdentity(opening.identities, "externalIdempotencyKeys", key);
  approvedWorkplaceCashRegistrations.add(r);
  const candidate = stageAccountingTransaction(opening, tx, r);
  checkWorkplaceCashOpening(state, observeWorkplaceCashPosting(workplace, tx, run));
  commitCandidate(state, candidate);
  return tx;
}

function validateWorkplaceCashPosting(state: AuthoritativeState, proof: D2PostedTransactionProof,
  r: Extract<D2PostingRegistration, { readonly kind: "workplace_cash_original" }>): void {
  const { selection } = r.workplace, account = state.accounts[selection.destinationAccountId];
  const payroll = r.workplace.payroll;
  const bank = payroll === undefined ? undefined : state.accounts[payroll.bankAccountId];
  if (r.nativeHousehold !== undefined || r.role !== "original" || r.operationId !== selection.operationId || r.householdId !== selection.householdId ||
      r.personId !== selection.personId || r.bankAccountId !== (payroll?.bankAccountId ?? selection.destinationAccountId) || account?.ownerId !== selection.personId ||
      account.kind !== "retirement" || (payroll === undefined ? !samePaymentValue(workplaceCashTransaction(r.workplace), proof.transaction) :
        bank?.ownerId !== payroll.bankOwnerId || bank.kind !== payroll.bankKind || proof.transaction.id !== payroll.originalTransactionId ||
        proof.transaction.type !== "payroll_income" || state.positions[payroll.positionId]?.accountId !== selection.destinationAccountId) ||
      !samePaymentValue(workplaceCashContribution(r.workplace), state.contributions?.[r.operationId]))
    d2Invalid("Workplace deposit journal and capacity usage differ from their source-bound effect");
}

const approvedIraConversionRegistrations = new WeakSet<D2PostingRegistration>();
const iraConversionKeys = ({ selection, claimId, authorizationId }: IraConversionPosting) => [
  idempotencyKey("ira-conversion:operation", selection.operationId), idempotencyKey("ira-conversion:claim", claimId),
  idempotencyKey("ira-conversion:authorization", authorizationId),
];
const iraConversionTransaction = ({ selection, gross }: IraConversionPosting) => createAccountingTransaction({
  id: accountingTransactionId(selection.operationId), date: instant(`${selection.effectiveAt}T00:00:00.000Z`),
  type: selection.movement === "nondeductible_regular_contribution" ? "ira_nondeductible_cash_contribution" :
    selection.movement === "direct_traditional_rollover" ? "ira_traditional_rollover_direct" : "ira_roth_conversion_direct",
  legs: [createAccountingLeg({ type: "cash", posting: "debit", amount: gross, cashFlowClass: "investing", accountId: domainId("account", selection.destinationAccountId) }),
    createAccountingLeg({ type: "cash", posting: "credit", amount: gross, cashFlowClass: "investing", accountId: domainId("account", selection.sourceAccountId) })],
});
const observeIraConversionPosting = (posting: IraConversionPosting, context: D2SettlementSourceContext): IraConversionObservation => {
  const fresh = iraConversionAuthority?.(posting.selection, posting.run, context);
  if (!fresh || !samePaymentValue(posting, fresh.posting)) return d2Invalid("IRA conversion original is unavailable or changed");
  return fresh;
};

const iraNondeductibleContribution = ({ selection, regularCapacity, gross, permissionRuleId }: IraConversionPosting): ContributionState | undefined => {
  if (regularCapacity === undefined) return undefined;
  const { personId, effectiveAt, destinationAccountId, operationId } = selection;
  const year = Number(effectiveAt.slice(0, 4)), { maximum, compensationMaximum, used, compensationRuleId } = regularCapacity;
  const sharedLimit = maximum.compare(compensationMaximum) <= 0 ? maximum : compensationMaximum;
  return { id: operationId, at: instant(`${effectiveAt}T00:00:00.000Z`), personId, accountId: destinationAccountId,
    character: "traditional_ira", amount: gross, eligibleDeduction: regularCapacity.deductibleAmount ?? Money.zero(gross.currency), buckets: [
      { identity: iraSharedBucket(personId, year), amount: gross, annualLimit: sharedLimit, usedBefore: used,
        remainingBefore: sharedLimit.minus(used), ruleIds: [permissionRuleId] },
      { identity: `person:${personId}:ira_compensation:${year}`, amount: gross, annualLimit: compensationMaximum,
        usedBefore: used, remainingBefore: compensationMaximum.minus(used), ruleIds: [compensationRuleId] },
    ] };
};

function checkIraConversionOpening(state: AuthoritativeState, { posting, history, regularUsage }: IraConversionObservation): void {
  const { selection, gross } = posting;
  const source = state.accounts[selection.sourceAccountId], destination = state.accounts[selection.destinationAccountId];
  if (!source || !destination || source.kind !== (posting.regularCapacity?.bankKind ?? "retirement") || destination.kind !== "retirement" || source.ownerId !== selection.personId ||
      destination.ownerId !== selection.personId || !source.cash.equals(posting.sourceCashBefore) ||
      !destination.cash.equals(posting.destinationCashBefore) || source.cash.compare(gross) < 0)
    return d2Invalid("IRA conversion must match exact owned custody cash and recipient balances");
  const contribution = iraNondeductibleContribution(posting);
  if (contribution !== undefined) {
    const expected = contribution.buckets[0]!;
    const byOperation = new Map(regularUsage?.map(row => [row.operationId, row]));
    const scoped = Object.values(state.contributions ?? {}).filter(entry => entry.buckets.some(bucket => bucket.identity === expected.identity));
    const matching = scoped.filter(entry => entry.buckets.some(bucket => bucket.identity === expected.identity && bucket.amount.isPositive()));
    if (scoped.some(entry => entry.buckets.some(bucket => bucket.identity === expected.identity && !bucket.annualLimit.equals(expected.annualLimit))) ||
        matching.length !== byOperation.size || matching.some(entry => {
      const original = byOperation.get(entry.id), bucket = entry.buckets.find(row => row.identity === expected.identity)!;
      return !original || entry.personId !== selection.personId || entry.accountId !== original.accountId ||
        entry.at.slice(0, 10) !== original.effectiveAt || entry.character !== original.character ||
        !entry.amount.equals(original.amount) || !bucket.amount.equals(original.amount);
    })) d2Invalid("Nondeductible contribution requires matching independent and canonical person-year IRA use");
    // Regular IRA history has its own complete usage inventory. Conversion
    // and rollover rows cannot supply or consume regular contribution room.
    return;
  }
  const byOperation = new Map(history.map(row => [row.operationId, row]));
  for (const proof of Object.values(state.d2PostedTransactions ?? {})) {
    const r = proof.registration;
    if (r.kind !== "ira_conversion_original" || r.personId !== selection.personId || r.conversion.selection.movement !== selection.movement ||
        proof.transaction.date.slice(0, 4) !== selection.effectiveAt.slice(0, 4)) continue;
    const prior = r.conversion, original = byOperation.get(r.operationId);
    if (r.householdId !== selection.householdId || !original || original.claimId !== prior.claimId || original.authorizationId !== prior.authorizationId ||
        original.sourceAccountId !== prior.selection.sourceAccountId || original.destinationAccountId !== prior.selection.destinationAccountId ||
        !original.gross.equals(prior.gross)) d2Invalid("Original IRA conversion history omits or changes a committed same-year conversion");
  }
}

export function applyIraConversionAtomically(state: AuthoritativeState, selection: IraConversionPosting["selection"], context: RunContext): AccountingTransaction {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const run = freezePayment({ runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd });
  const observation = iraConversionAuthority?.(freezePayment(selection), run, run) ?? d2Invalid("IRA conversion requires independent custody, instruction, permission and history originals");
  const conversion = freezePayment(observation.posting);
  checkIraConversionOpening(state, observation);
  const r: D2PostingRegistration = { kind: "ira_conversion_original", role: "original", operationId: selection.operationId,
    householdId: domainId("household", selection.householdId), personId: domainId("person", selection.personId),
    bankAccountId: domainId("account", conversion.regularCapacity === undefined ? selection.destinationAccountId : selection.sourceAccountId), conversion };
  const tx = iraConversionTransaction(conversion), opening = cloneAuthoritativeState(state);
  const contribution = iraNondeductibleContribution(conversion);
  if (contribution !== undefined) {
    if (opening.contributions?.[contribution.id] !== undefined) d2Invalid("Duplicate IRA contribution identity");
    opening.contributions = { ...opening.contributions, [contribution.id]: freezePayment(contribution) };
  }
  for (const key of iraConversionKeys(conversion)) registerAuthoritativeIdentity(opening.identities, "externalIdempotencyKeys", key);
  approvedIraConversionRegistrations.add(r);
  const candidate = stageAccountingTransaction(opening, tx, r);
  checkIraConversionOpening(state, observeIraConversionPosting(conversion, run));
  commitCandidate(state, candidate);
  return tx;
}

function validateIraConversionPosting(state: AuthoritativeState, proof: D2PostedTransactionProof,
  r: Extract<D2PostingRegistration, { readonly kind: "ira_conversion_original" }>): void {
  const { selection } = r.conversion, source = state.accounts[selection.sourceAccountId], destination = state.accounts[selection.destinationAccountId];
  if (r.nativeHousehold !== undefined || r.role !== "original" || r.operationId !== selection.operationId || r.householdId !== selection.householdId ||
      r.personId !== selection.personId ||
      r.bankAccountId !== (r.conversion.regularCapacity === undefined ? selection.destinationAccountId : selection.sourceAccountId) ||
      source?.ownerId !== selection.personId ||
      source.kind !== (r.conversion.regularCapacity?.bankKind ?? "retirement") || destination?.ownerId !== selection.personId || destination.kind !== "retirement" ||
      !samePaymentValue(iraConversionTransaction(r.conversion), proof.transaction) ||
      !samePaymentValue(iraNondeductibleContribution(r.conversion), state.contributions?.[r.operationId]))
    d2Invalid("IRA movement journal and regular capacity effect must match the independently admitted movement");
}
// A separate commitment inventory binds posting identity to its original
// operation/source registration. It is consistency evidence, not provider auth.
const mixedPostingCommitments = new WeakMap<D2PostedTransactionProof, IdempotencyKey>();
const d2PostingKey = (proof: D2PostedTransactionProof): IdempotencyKey => {
  const exact = mixedPostingCommitments.get(proof);
  if (exact !== undefined) return exact;
  const binding = paymentValue({ transactionId: proof.transaction.id, writer: proof.writer, registration: proof.registration });
  // Current loan and paid-expense commitments bind the whole registration
  // without storing a second copy in the identity inventory.
  return idempotencyKey("d2-shared:posted-proof", proof.registration.kind === "fixed_loan_original" || proof.registration.kind === "education_529_cash" || proof.registration.kind === "education_529_roth" || proof.registration.kind === "workplace_cash_original" || proof.registration.kind === "ira_conversion_original" ||
    (proof.registration.kind === "consumer_debt_original" && proof.registration.evidence.version === "b1-debt-posting/v3") ||
    (proof.registration.kind === "household_domain" && (proof.registration.evidence.version === "household-domain-posting/v2" ||
      proof.registration.evidence.version === "household-domain-posting/v4"))
    ? `sha256:${sha256(binding)}` : binding);
};
const generatedD2PostingProofs = new WeakSet<D2PostedTransactionProof>();
const d2PostingWrite = (_key: string, previous: D2PostedTransactionProof | undefined, next: D2PostedTransactionProof | undefined): void => {
  if (previous !== undefined && (next === undefined || paymentValue(previous) !== paymentValue(next)))
    d2Invalid("Committed posting proof cannot be removed or rewritten");
  if (previous === undefined && (next === undefined || !generatedD2PostingProofs.has(next)))
    d2Invalid("Only the canonical accounting writer can append a posting proof");
};
const d2PostingRecords = new WeakMap<object, PersistentStringIndex<D2PostedTransactionProof>>();
const createD2PostingRecord = (index: PersistentStringIndex<D2PostedTransactionProof>): Record<AccountingTransactionId, D2PostedTransactionProof> => {
  const { record } = indexedRecord(index, false, d2PostingWrite);
  d2PostingRecords.set(record, index);
  return record;
};
const cloneD2PostingRecord = (record: Record<AccountingTransactionId, D2PostedTransactionProof>) =>
  createD2PostingRecord(d2PostingRecords.get(record)?.fork()
    ?? (indexedRecords.get(record)?.index as PersistentStringIndex<D2PostedTransactionProof> | undefined)?.fork() ?? new PersistentStringIndex(
    Object.entries(record).map(([key, value]) => [key, freezePayment(value)] as const)));
const d2PostingIndex = (record: AuthoritativeState["d2PostedTransactions"]): PersistentStringIndex<object> =>
  (record === undefined ? undefined : indexedRecords.get(record)?.index)?.fork()
    ?? new PersistentStringIndex<object>(Object.entries(record ?? {}));
interface D2PostingHistory {
  readonly index: PersistentStringIndex<object>;
  readonly inventory: PersistentStringIndex<string>;
  readonly bindings: PersistentStringIndex<D2PostingRegistration & { readonly currency: Currency }>;
  readonly sources: PersistentStringIndex<D2PostingRegistration>;
  /** References into the same archive; legacy families need no additional scan. */
  readonly sourceProofs: PersistentStringIndex<D2PostedTransactionProof>;
  readonly consumerBankEvents: PersistentStringIndex<string>;
  readonly consumerIssuerAuthorizations: PersistentStringIndex<string>;
  readonly helocPrincipalCounts: PersistentStringIndex<number>;
  readonly helocPrincipalPrefixes: PersistentStringIndex<HelocPrincipalPrefix>;
  readonly helocJournalFrontiers: PersistentStringIndex<{ readonly ordinal: number; readonly date: Instant }>;
  readonly helocJournalIdentities: PersistentStringIndex<{ readonly owner: string; readonly ordered: boolean }>;
  readonly consumerClaimTotals: PersistentStringIndex<{ readonly recognized: boolean; readonly settled: Money; readonly settlements: number }>;
  readonly consumerClaimRoot?: PersistentStringIndex<object>;
  readonly pensionClaimRoot?: PersistentStringIndex<object>;
  readonly cardRefundTotals: PersistentStringIndex<Money>;
  readonly s4Proofs: PersistentStringIndex<D2PostedTransactionProof>;
  readonly unfundedPremiumTotals: PersistentStringIndex<Money>;
  readonly payrollIntervals: PersistentStringIndex<IndexNode<PayrollPostingInterval>>;
  readonly fixedLoanTotals: PersistentStringIndex<{ readonly amount: Money; readonly inventoryDigest: string }>;
  readonly fsaPaidOriginals: PersistentStringIndex<FsaPaidHistory>;
  readonly fsaDeposits: PersistentStringIndex<number>;
  readonly identities: AuthoritativeIdentityRegistry;
}
const d2PostingHistories = new WeakMap<AuthoritativeState, D2PostingHistory>();
interface FsaPaidOriginal {
  readonly at: Instant;
  readonly original: QualifiedFsaEvent["paidOriginals"][number];
}
interface FsaPaidHistory {
  readonly byId: PersistentStringIndex<FsaPaidOriginal>;
  readonly byTime: PersistentStringIndex<string>;
}
export const postedHelocPrincipalCount = (state: AuthoritativeState, id: LiabilityId): number => {
  if (!d2PostingHistories.has(state)) validateD2PostingHistory(state);
  return d2PostingHistories.get(state)?.helocPrincipalCounts.get(id) ?? 0;
};
type HelocBinding = ConsumerDebtPostingEvidence["query"]["binding"];
const helocPrincipalLeg = (tx: AccountingTransaction, evidence: ConsumerDebtPostingEvidence) =>
  evidence.query.binding.family !== "heloc" ? undefined : tx.legs.find(leg => leg.type === "liability" && leg.entityId === evidence.liabilityId);
const helocPrincipalKey = (id: LiabilityId, count: number) => JSON.stringify([id, count]);
const helocPrincipalScope = (binding: HelocBinding) => [
  binding.liabilityId, binding.householdId, binding.personId, binding.legalOwnerId, binding.bankAccountId,
  binding.issuerId, binding.issuerAccountId, binding.issuer.publisherId, binding.issuer.locator,
];
export const helocPrincipalGenesis = (binding: HelocBinding) =>
  `sha256:${sha256(JSON.stringify(["b1-heloc-principal-checkpoint/v1", helocPrincipalScope(binding)]))}`;

/** Shared wire identity for the issuer's independently authored principal rows. */
export function extendHelocPrincipalCommitment(prior: string, row: {
  readonly transactionId: string; readonly eventId: string; readonly eventAt: Instant;
  readonly direction: "debit" | "credit"; readonly principal: Money; readonly cash: Money;
  readonly issuerAuthorizationId: string; readonly bankAuthorizationId: string;
  readonly issuerDigest: string; readonly bankDigest: string; readonly obligationDigest?: string;
}): string {
  return `sha256:${sha256(JSON.stringify([prior, row.transactionId, row.eventId, row.eventAt, row.direction,
    row.principal.currency.code, row.principal.amount.toString(), row.cash.amount.toString(), row.issuerAuthorizationId,
    row.bankAuthorizationId, row.issuerDigest, row.bankDigest, row.obligationDigest ?? null]))}`;
}

interface HelocPrincipalPrefix {
  readonly genesis: string;
  readonly commitment: string;
  readonly valid: boolean;
  readonly date: Instant;
  readonly firstDate: Instant;
  readonly transactionId: AccountingTransactionId;
  readonly journalOrdinal?: number;
  readonly run: ConsumerDebtPostingEvidence["query"]["run"];
  readonly original: Money;
  readonly balance: Money;
  readonly peak: Money;
  readonly firstDraw?: Instant;
  readonly lastDraw?: Instant;
}

export interface HelocPrincipalHistoryView {
  readonly count: number;
  readonly balance: Money;
  readonly prefix: (count: number) => HelocPrincipalPrefix | undefined;
  readonly posting: (id: AccountingTransactionId) => D2PostedTransactionProof | undefined;
}

export function postedHelocPrincipalPrefix(state: AuthoritativeState, id: LiabilityId, count: number): HelocPrincipalPrefix | undefined {
  measureHelocPrincipalHistory(state, { consumerHelocPrincipalPrefixLookups: 1 });
  if (!d2PostingHistories.has(state)) validateD2PostingHistory(state);
  return d2PostingHistories.get(state)?.helocPrincipalPrefixes.get(helocPrincipalKey(id, count));
}

export function measureHelocPrincipalHistory(state: AuthoritativeState, counts: Readonly<Record<string, number>>): void {
  try { executionStateIndexes.get(state)?.historyMeter?.(counts); }
  catch { /* Instrumentation cannot change journal admission. */ }
}

function appendHelocPrincipalPrefix(proof: D2PostedTransactionProof, evidence: ConsumerDebtPostingEvidence, count: number,
  prefixes: PersistentStringIndex<HelocPrincipalPrefix>): void {
  const tx = proof.transaction;
  const principal = helocPrincipalLeg(tx, evidence)!;
  const prior = prefixes.get(helocPrincipalKey(evidence.liabilityId, count - 1));
  const genesis = helocPrincipalGenesis(evidence.query.binding);
  const cash = tx.legs.find(leg => leg.type === "cash")!;
  const draw = principal.posting === "credit";
  const original = prior?.original ?? evidence.balanceBefore;
  const balance = draw ? evidence.balanceBefore.plus(principal.amount) : evidence.balanceBefore.minus(principal.amount);
  const peak = prior?.peak ?? original;
  const firstDraw = prior?.firstDraw ?? (draw ? tx.date : undefined);
  const lastDraw = draw ? tx.date : prior?.lastDraw;
  const { run } = evidence.query;
  const commitment = extendHelocPrincipalCommitment(prior?.commitment ?? genesis, { transactionId: tx.id, eventId: evidence.eventId,
    eventAt: tx.date, direction: principal.posting, principal: principal.amount, cash: cash.amount,
    issuerAuthorizationId: evidence.issuerAuthorizationId!, issuerDigest: evidence.issuerDigest,
    bankAuthorizationId: evidence.bank!.authorizationId, bankDigest: evidence.bank!.digest,
    ...(evidence.obligationDigest === undefined ? {} : { obligationDigest: evidence.obligationDigest }) });
  prefixes.set(helocPrincipalKey(evidence.liabilityId, count), Object.freeze({ genesis, commitment,
    valid: !balance.isNegative() && (prior === undefined || prior.valid && prior.genesis === genesis &&
      prior.run.scenarioId === run.scenarioId && (prior.date < run.simulationStart || sameHelocPrincipalRun(prior.run, run)) &&
      prior.date <= tx.date && prior.balance.equals(evidence.balanceBefore)),
    date: tx.date, firstDate: prior?.firstDate ?? tx.date, transactionId: tx.id, original, balance, run,
    ...(proof.registration.kind === "consumer_debt_original" && proof.registration.helocJournalOrdinal !== undefined
      ? { journalOrdinal: proof.registration.helocJournalOrdinal } : {}),
    peak: peak.compare(balance) >= 0 ? peak : balance,
    ...(firstDraw === undefined ? {} : { firstDraw }), ...(lastDraw === undefined ? {} : { lastDraw }),
  }));
}

export function sameHelocPrincipalRun(left: HelocPrincipalPrefix["run"], right: HelocPrincipalPrefix["run"]): boolean {
  return left.runId === right.runId && left.scenarioId === right.scenarioId && left.asOf === right.asOf &&
    left.dataCutoff === right.dataCutoff && left.simulationStart === right.simulationStart && left.simulationEnd === right.simulationEnd;
}
interface PayrollPostingInterval {
  readonly proof: D2PostedTransactionProof;
  readonly start: Instant;
  readonly end: Instant;
  readonly scopes: readonly string[];
}
const payrollScopes = (householdId: string, planId: string, coverageId: string, owner: string, members: readonly string[]) =>
  [["plan", planId], ["coverage", coverageId]].flatMap(([kind, id]) =>
    [JSON.stringify([householdId, kind, id, "payer", owner]),
      ...[...new Set(members)].sort().map(member => JSON.stringify([householdId, kind, id, "member", member]))]);
const payrollInterval = (proof: D2PostedTransactionProof, source: PayrollHealthSourceBinding,
  members: readonly string[] = [source.ownerId]): PayrollPostingInterval =>
  ({ proof, start: source.periodStart, end: source.periodEnd,
    scopes: payrollScopes(source.householdId, source.planId, source.coverageId, source.ownerId, members) });
const payrollIntervalNode = (key: string, value: PayrollPostingInterval, left?: IndexNode<PayrollPostingInterval>,
  right?: IndexNode<PayrollPostingInterval>): IndexNode<PayrollPostingInterval> => {
  let maxEnd = value.end;
  if (left?.maxEnd !== undefined && left.maxEnd > maxEnd) maxEnd = left.maxEnd;
  if (right?.maxEnd !== undefined && right.maxEnd > maxEnd) maxEnd = right.maxEnd;
  return { ...indexNode(key, value, left, right), maxEnd };
};
const appendPayrollInterval = (index: D2PostingHistory["payrollIntervals"], value: PayrollPostingInterval): void => {
  const key = `${value.start}:${value.proof.transaction.id}`;
  const insert = (node: IndexNode<PayrollPostingInterval> | undefined): IndexNode<PayrollPostingInterval> => {
    if (!node) return payrollIntervalNode(key, value);
    return indexBalance(key < node.key ? payrollIntervalNode(node.key, node.value, insert(node.left), node.right)
      : payrollIntervalNode(node.key, node.value, node.left, insert(node.right)), payrollIntervalNode);
  };
  for (const scope of value.scopes) index.set(scope, insert(index.get(scope)));
};

/** Internal query over canonical posting references. Each selected proof is
 * independently requalified before its metadata is returned to the guard. */
export const visitOverlappingPayrollHealthPostings = (state: AuthoritativeState, context: D2SettlementSourceContext,
  premium: { readonly householdId: string; readonly planId: string; readonly coverageId: string;
    readonly payerId: string; readonly memberIds: readonly string[]; readonly start: Instant; readonly end: Instant },
  inspect: (source: PayrollHealthSourceBinding, members?: readonly string[]) => void,
  count: (counts: Readonly<Record<string, number>>) => void): void => {
  const history = d2PostingHistories.get(state);
  const record = state.d2PostedTransactions;
  if (record === undefined && history === undefined) return;
  const root = record === undefined ? undefined : indexedRecords.get(record)?.index;
  if (history === undefined || (record === undefined ? history.index.size !== 0
    : root === undefined || !history.index.sharesRoot(root)))
    validateD2PostedTransactions(state);
  const index = d2PostingHistories.get(state)!.payrollIntervals;
  const candidates = new Map<string, PayrollPostingInterval>();
  let visits = 0;
  const visit = (node: IndexNode<PayrollPostingInterval> | undefined): void => {
    if (!node) return;
    visits++;
    if (node.maxEnd! <= premium.start) return;
    visit(node.left);
    if (node.value.start >= premium.end) return;
    if (node.value.end > premium.start) candidates.set(node.value.proof.transaction.id, node.value);
    visit(node.right);
  };
  const scopes = payrollScopes(premium.householdId, premium.planId, premium.coverageId, premium.payerId, premium.memberIds);
  for (const scope of scopes) visit(index.get(scope));
  count({ premiumPayrollHistoryScopeLookups: scopes.length, premiumPayrollHistoryIndexVisits: visits,
    premiumPayrollHistoryCandidates: candidates.size });
  for (const id of [...candidates.keys()].sort()) {
    const interval = candidates.get(id)!, proof = interval.proof;
    const composite = householdPayrollHealthPostingEvidence(proof, context);
    const source = (composite?.deduction ?? requalifyPayrollHealthPosting(proof, context)).source;
    const observed = payrollInterval(proof, source, composite?.memberIds);
    if (observed.start !== interval.start || observed.end !== interval.end || !samePaymentValue(observed.scopes, interval.scopes))
      d2Invalid("Payroll health posting scope or interval changed");
    inspect(source, composite?.memberIds);
  }
};
const validatePayrollHealthPosting = (state: AuthoritativeState, proof: D2PostedTransactionProof): void => {
  const r = proof.registration;
  if (r.kind !== "payroll_health_deduction") return;
  const d = r.deduction, s = d.source, tx = proof.transaction;
  const strings = [s.sourceId, s.sourceVersion, s.householdId, s.ownerId, s.incomeId, s.employerId, s.occurrenceId,
    s.transactionId, s.bankAccountId, s.coverageId, s.planId, s.electionId, s.claimId, d.expenseId];
  if (d.version !== "payroll-health-deduction/v1" || s.version !== "payroll-health-source/v1" ||
      strings.some(v => typeof v !== "string" || !v.trim()) || r.role !== "original" || r.operationId !== tx.id ||
      r.personId !== s.ownerId || r.householdId !== s.householdId || r.bankAccountId !== s.bankAccountId ||
      tx.id !== s.transactionId || tx.type !== "payroll_income" || tx.date !== d.at)
    d2Invalid("Payroll health original wage identity mismatch");
  for (const at of [d.at, s.dueAt, s.periodStart, s.periodEnd, s.publishedAt, s.knownAt]) instant(at);
  if (s.periodStart > d.at || d.at >= s.periodEnd || s.dueAt !== d.at || s.publishedAt > s.knownAt || s.knownAt > d.at ||
      d.deductionInventory.length !== 1 || d.deductionInventory[0] !== s.claimId ||
      new Set(d.contributions.map(c => c.id)).size !== d.contributions.length ||
      new Set(d.withholding.map(c => c.jurisdiction)).size !== d.withholding.length)
    d2Invalid("Payroll health effective period or complete deduction inventory mismatch");
  const bank = state.accounts[s.bankAccountId];
  if (!bank || bank.ownerId !== s.ownerId) d2Invalid("Payroll health BANK ownership mismatch");
  for (const value of [d.gross, d.employeeAmount, d.employerAmount, ...d.contributions.map(c => c.amount), ...d.withholding.map(c => c.amount)])
    if (!(value instanceof Money) || value.isNegative() || !value.currency.equals(bank!.cash.currency) || !value.amount.fitsScale(value.currency.minorUnitScale))
      d2Invalid("Payroll health requires nonnegative exact same-currency money");
  const expenses = tx.legs.filter(l => l.type === "expense");
  if (d.employeeAmount.isZero() ? expenses.length !== 0 : expenses.length !== 1 || expenses[0]!.posting !== "debit" ||
      !("entityId" in expenses[0]!) || expenses[0]!.entityId !== d.expenseId || !expenses[0]!.amount.equals(d.employeeAmount))
    d2Invalid("Payroll health expense differs from exact employee member share");
  const total = (type: AccountingTransaction["legs"][number]["type"], posting: "debit" | "credit") =>
    tx.legs.filter(l => l.type === type && l.posting === posting).reduce((sum, l) => sum.plus(l.amount), Money.zero(d.gross.currency));
  const contributions = d.contributions.reduce((sum, c) => sum.plus(c.amount), Money.zero(d.gross.currency));
  const withholding = d.withholding.reduce((sum, c) => sum.plus(c.amount), Money.zero(d.gross.currency));
  if (tx.legs.some(l => !["cash", "asset", "income", "expense"].includes(l.type) ||
      (l.type === "cash" && (l.accountId !== s.bankAccountId || l.posting !== "debit")) ||
      (l.type === "asset" && l.posting !== "debit") || (l.type === "income" && l.posting !== "credit")) ||
      tx.legs.filter(l => l.type === "income").length !== 1 || !total("income", "credit").equals(d.gross) ||
      !total("asset", "debit").equals(contributions.plus(withholding)) ||
      !total("cash", "debit").plus(contributions).plus(withholding).plus(d.employeeAmount).equals(d.gross))
    d2Invalid("Payroll health signed gross/contribution/credit/expense/cash reconciliation failed");
};
export const requalifyPayrollHealthPosting = (proof: D2PostedTransactionProof, context: D2SettlementSourceContext): PayrollHealthDeductionEvidence => {
  if (proof.registration.kind !== "payroll_health_deduction") return d2Invalid("Missing original payroll health posting");
  const d = proof.registration.deduction, qualified = qualifyPayrollHealthSource(d.source, context);
  if (qualified.status !== "qualified") throw new Error(`PAYROLL_HEALTH_SOURCE_INCOMPLETE: ${qualified.reason}`);
  if (!samePaymentValue(qualified.deduction, d) || !samePaymentValue(qualified.transaction, proof.transaction))
    d2Invalid("Original payroll health source, legal bases or signed journal changed");
  return d;
};
/** Existing immutable posting archive is the sole payroll health receipt store. */
export const payrollHealthPostingEvidence = (state: AuthoritativeState, transactionId: AccountingTransactionId,
  context: D2SettlementSourceContext): PayrollHealthDeductionEvidence | undefined => {
  const proof = state.d2PostedTransactions?.[transactionId];
  if (proof?.registration.kind !== "payroll_health_deduction") return undefined;
  validatePayrollHealthPosting(state, proof);
  return requalifyPayrollHealthPosting(proof, context);
};
const approvedPayrollHealthRegistrations = new WeakSet<D2PostingRegistration>();
export const applyPayrollHealthTransactionAtomically = (state: AuthoritativeState, transaction: AccountingTransaction,
  deduction: PayrollHealthDeductionEvidence, context: D2SettlementSourceContext): void => {
  const registration: D2PostingRegistration = { kind: "payroll_health_deduction", role: "original", operationId: transaction.id,
    householdId: deduction.source.householdId, personId: deduction.source.ownerId, bankAccountId: deduction.source.bankAccountId, deduction };
  requalifyPayrollHealthPosting({ schemaVersion: "d2-shared/posted-transaction/v1", writer: "applyAccountingTransactionAtomically/v1", registration, transaction }, context);
  approvedPayrollHealthRegistrations.add(registration);
  applyAccountingTransactionAtomically(state, transaction, registration);
};
const d2PostingCurrencyChecks = new WeakMap<Currency, PersistentStringIndex<object>>();
const approvedHouseholdRegistrations = new WeakSet<D2PostingRegistration>();
const householdFamilies: readonly HouseholdEconomicFamily[] = ["wage", "payroll_health", "ssa", "pension", "retirement",
  "fsa", "card", "heloc", "medicare", "health_premium", "education", "fixed_income"];
const householdToken = (s: string): boolean => typeof s === "string" && s.trim().length > 0 && s.length <= 256;
const compactHouseholdEvidence = (e: HouseholdDomainPostingEvidence): HouseholdDomainPostingEvidence => ({
  ...(e.version === "household-domain-posting/v2"
    ? { version: e.version, paidExpenseBinding: e.paidExpenseBinding }
    : e.version === "household-domain-posting/v3" ? { version: e.version, fsa: e.fsa }
    : e.version === "household-domain-posting/v4" ? { version: e.version, recognitionBinding: e.recognitionBinding,
      occurrenceId: e.occurrenceId } : { version: e.version }),
  context: { runId: e.context.runId, eventId: e.context.eventId, eventAt: e.context.eventAt, asOf: e.context.asOf,
    dataCutoff: e.context.dataCutoff, householdId: e.context.householdId, personId: e.context.personId,
    bankAccountId: e.context.bankAccountId, direction: e.context.direction,
    ...(e.context.pensionRun === undefined ? {} : { pensionRun: { scenarioId: e.context.pensionRun.scenarioId,
      start: e.context.pensionRun.start, end: e.context.pensionRun.end } }) },
  route: { version: e.route.version, accountKind: e.route.accountKind, publisherId: e.route.publisherId,
    sourceId: e.route.sourceId, revisionId: e.route.revisionId, digest: e.route.digest,
    ...(e.route.personOwnerId === undefined ? {} : { personOwnerId: e.route.personOwnerId }) },
  originals: e.originals.map(w => ({ original: { version: w.original.version, family: w.original.family,
    publisherId: w.original.publisherId, sourceId: w.original.sourceId, revisionId: w.original.revisionId, digest: w.original.digest },
    source: { kind: w.source.kind, id: w.source.id } as HouseholdEconomicParty,
    payer: { kind: w.payer.kind, id: w.payer.id } as HouseholdEconomicParty, beneficiary: w.beneficiary })),
  ...(e.pension === undefined ? {} : { pension: { claimId: e.pension.claimId, paymentId: e.pension.paymentId,
    receiptId: e.pension.receiptId, ...(e.pension.basisRecovered === undefined ? {} : { basisRecovered: e.pension.basisRecovered }),
    ...(e.pension.basisLaw === undefined ? {} : { basisLaw: { method: e.pension.basisLaw.method, ruleSnapshotId: e.pension.basisLaw.ruleSnapshotId,
      ruleVersion: e.pension.basisLaw.ruleVersion } }),
    withholding: e.pension.withholding.map(w => ({ jurisdiction: w.jurisdiction,
      taxYear: w.taxYear, amount: w.amount })) } }),
});
// VS2 puts the very same traces on both transactions and every leg, and
// recognizes one expense against one payable before the single BANK debit.
const vs2ExpenseRecognition = (settlement: AccountingTransaction, c: HouseholdBankEventContext,
  original: HouseholdPaidExpenseOriginal): AccountingTransaction => {
  const { expenseId, occurrenceId, claimId, period } = original;
  const [liability, cash] = settlement.legs;
  if (settlement.legs.length !== 2 || liability?.type !== "liability" || liability.posting !== "debit" ||
      cash?.type !== "cash" || cash.posting !== "credit" || cash.cashFlowClass !== "operating" ||
      cash.accountId !== c.bankAccountId || !liability.amount.equals(cash.amount) || !cash.amount.isPositive() ||
      !settlement.traceRefs?.length || !samePaymentValue(liability.traceRefs, settlement.traceRefs) ||
      !samePaymentValue(cash.traceRefs, settlement.traceRefs) ||
      c.direction !== "debit" || !expenseId.trim() || !occurrenceId.trim() ||
      !(instant(period.start) <= c.eventAt && c.eventAt < instant(period.end)) ||
      claimId !== `obligation:recognition:expense:${expenseId}:${c.eventAt}` ||
      c.eventId !== `settlement:${claimId}` || settlement.id !== `tx:${c.eventId}`)
    return d2Invalid("Paid VS2 expense original has a different occurrence or settlement shape");
  const traceRefs = settlement.traceRefs;
  return createAccountingTransaction({
    id: accountingTransactionId(`tx:recognition:recognition:expense:${expenseId}:${c.eventAt}`),
    date: c.eventAt, type: "expense_recognition", traceRefs,
    legs: [
      createAccountingLeg({ type: "expense", posting: "debit", amount: liability.amount, traceRefs }),
      createAccountingLeg({ type: "liability", posting: "credit", entityId: liability.entityId, amount: liability.amount, traceRefs }),
    ],
  });
};
const householdPostingObservation = (transaction: AccountingTransaction, evidence: HouseholdDomainPostingEvidence,
  currentCutoffCheck = false, sealedMedicareExpense = false): (() => HouseholdPayrollHealthEvidence | undefined) => {
  const { context: c, route, originals } = freezePayment(evidence);
  if (originals.length > 8 || !samePaymentValue(evidence, compactHouseholdEvidence(evidence)))
    d2Invalid("Household evidence permits only bounded typed references and event context");
  if (c.pensionRun !== undefined) {
    const run = c.pensionRun;
    instant(run.start); instant(run.end);
    if (originals.length !== 1 || originals[0]?.original.family !== "pension" || !evidence.pension || !householdToken(run.scenarioId) ||
        c.eventAt < run.start || c.eventAt >= run.end || c.direction !== "credit") d2Invalid("Invalid original pension run scope");
  }
  if (evidence.pension !== undefined && (c.pensionRun === undefined || evidence.version !== "household-domain-posting/v1"))
    d2Invalid("Pension proof requires its original scoped run");
  instant(c.asOf); instant(c.dataCutoff); instant(c.eventAt);
  const expense = transaction.type === "expense_settlement";
  if (evidence.version === "household-domain-posting/v2"
    ? !expense || typeof evidence.paidExpenseBinding !== "string" || !/^[a-f0-9]{64}$/.test(evidence.paidExpenseBinding)
    : (evidence.version !== "household-domain-posting/v1" && evidence.version !== "household-domain-posting/v3") ||
      Object.hasOwn(evidence, "paidExpenseBinding"))
    d2Invalid("Missing, invalid or misplaced paid expense binding");
  if (expense && originals.length !== 1) d2Invalid("Paid VS2 expense requires one independent original");
  const healthPremiumDebit = expense && evidence.version === "household-domain-posting/v2" &&
    c.direction === "debit" && originals.length === 1 && originals[0]?.original.family === "health_premium" &&
    originals[0].payer.kind === "person" && originals[0].payer.id === c.personId;
  if (route.version !== "household-bank-route/v1" ||
      ![c.runId, c.eventId, c.householdId, c.personId, c.bankAccountId, route.publisherId, route.sourceId, route.revisionId, route.digest].every(householdToken) ||
      c.dataCutoff > c.asOf || transaction.date !== c.eventAt || !["credit", "debit"].includes(c.direction) ||
      route.personOwnerId !== undefined && (route.personOwnerId !== c.personId || !healthPremiumDebit &&
        (c.direction !== "credit" || !originals.some(w => w.original.family === "wage" || w.original.family === "pension")))) d2Invalid("Household BANK route original unavailable or changed");
  let captured: HouseholdPaidExpenseOriginal | undefined;
  const checkExpense = sealedMedicareExpense ? (fresh: HouseholdPaidExpenseOriginal) => {
    // This closure belongs to one expected or posted observation at one
    // clock. Reuse only the pure journal/commitment work. Each call still
    // reads and qualifies the independent BANK and economic originals.
    if (captured !== undefined && matchingPaymentFields(captured, fresh)) return;
    validateQualifiedPaidExpense(fresh, transaction, c, evidence.paidExpenseBinding);
    captured = fresh;
  } : undefined;
  return () => {
    if (!householdBankRouteAuthority?.qualify(route, c, healthPremiumDebit ? "health_premium" : undefined))
      d2Invalid("Household BANK route original unavailable or changed");
    if (originals.length < 1 || originals.length > 8 || new Set(originals.map(o => o.original.family)).size !== originals.length)
      d2Invalid("Household posting requires distinct economic ORIGINAL families");
    if (transaction.type === "payroll_income" && originals.some(witness => witness.original.family === "payroll_health") &&
        (originals.length !== 2 || !originals.some(witness => witness.original.family === "wage") ||
          c.direction !== "credit"))
      d2Invalid("Composite payroll requires wage and payroll health originals and an independently owned BANK");
    const fsa = evidence.version === "household-domain-posting/v3" ? evidence.fsa : undefined;
    const payroll = fsa === undefined ? undefined : qualifyFsaRestrictedEvent(fsa, c, c).payroll;
    if (fsa !== undefined && (!payroll || transaction.type !== "payroll_income" ||
        !samePaymentValue(payroll.final, transaction) || fsa.scope.personId !== c.personId ||
        fsa.scope.householdId !== c.householdId || payroll.bankAccountId !== c.bankAccountId ||
        payroll.bankOwnerId !== (route.personOwnerId ?? c.householdId)))
      d2Invalid("Composed payroll requires an independently signed original and final paycheck");
    return qualifyHouseholdOriginals(transaction, c, originals, undefined, currentCutoffCheck, evidence.paidExpenseBinding, checkExpense,
      payroll === undefined || fsa === undefined ? undefined : { reference: fsa, original: payroll.original },
      route.personOwnerId ?? c.householdId, evidence.pension);
  };
};
function validateQualifiedPaidExpense(expense: HouseholdPaidExpenseOriginal, transaction: AccountingTransaction,
  context: HouseholdBankEventContext, binding: string | undefined): void {
  if (!samePaymentValue(expense.settlement, transaction) ||
      !samePaymentValue(expense.recognition, vs2ExpenseRecognition(transaction, context, expense)) ||
      (binding !== undefined && householdPaidExpenseBinding(expense) !== binding))
    d2Invalid("Independent paid VS2 expense ORIGINAL occurrence, period or recognition changed");
}
const qualifyHouseholdPosting = (transaction: AccountingTransaction, evidence: HouseholdDomainPostingEvidence,
  currentCutoffCheck = false): HouseholdPayrollHealthEvidence | undefined =>
  evidence.version === "household-domain-posting/v4"
    ? qualifyUnfundedPremiumRecognition(transaction, evidence)
    : householdPostingObservation(transaction, evidence, currentCutoffCheck)();

/** A recognition archive binds the original's expected journal without posting
 * any cash movement or allocating a settlement identity. */
function qualifyUnfundedPremiumRecognition(transaction: AccountingTransaction,
  evidence: Extract<HouseholdDomainPostingEvidence, { version: "household-domain-posting/v4" }>): undefined {
  const { context, route, originals, recognitionBinding } = evidence;
  const witness = originals[0];
  if (transaction.type !== "expense_recognition" || originals.length !== 1 || witness?.original.family !== "health_premium" ||
      !samePaymentValue(evidence, compactHouseholdEvidence(evidence)) || !/^[a-f0-9]{64}$/.test(recognitionBinding))
    return d2Invalid("Unfunded recognition requires one health premium original");
  const ref = witness.original;
  const original = householdEconomicAuthorities.get(JSON.stringify([ref.family, ref.publisherId]))?.qualify(ref, context)?.paidExpense;
  if (!original || original.occurrenceId !== evidence.occurrenceId || !samePaymentValue(original.recognition, transaction))
    return d2Invalid("Unfunded health premium recognition original missing or changed");
  householdPostingObservation(original.settlement, { version: "household-domain-posting/v2", context, route, originals,
    paidExpenseBinding: recognitionBinding })();
  return undefined;
}

const isHealthPremiumExpenseEvidence = (evidence: HouseholdDomainPostingEvidence):
  evidence is Extract<HouseholdDomainPostingEvidence, { version: "household-domain-posting/v2" }> =>
  evidence.version === "household-domain-posting/v2" && evidence.originals.length === 1 &&
  evidence.originals[0]?.original.family === "health_premium";

export function unfundedHealthPremiumEvidence(evidence: HouseholdDomainPostingEvidence,
  occurrenceId: GeneratedOccurrenceKey): HouseholdDomainPostingEvidence | undefined {
  if (!isHealthPremiumExpenseEvidence(evidence)) return undefined;
  const { paidExpenseBinding, ...rest } = evidence;
  return { ...rest, version: "household-domain-posting/v4", recognitionBinding: paidExpenseBinding, occurrenceId };
}
const qualifyHouseholdOriginals = (transaction: AccountingTransaction, c: HouseholdBankEventContext,
  originals: readonly HouseholdEconomicWitness[], nativeSource?: NativeHouseholdOriginalSource,
  currentCutoffCheck = false, paidExpenseBinding?: string,
  checkExpense?: (expense: HouseholdPaidExpenseOriginal) => void,
  fsa?: { readonly reference: FsaEventReference; readonly original: AccountingTransaction },
  expectedPayrollBankOwnerId?: string, pension?: PensionPostingIdentity): HouseholdPayrollHealthEvidence | undefined => {
  if (originals.length < 1 || originals.length > 8 || new Set(originals.map(o => o.original.family)).size !== originals.length)
    d2Invalid("Household posting requires distinct economic ORIGINAL families");
  const families = originals.map(o => o.original.family).sort();
  let payrollHealth: HouseholdPayrollHealthEvidence | undefined;
  for (const witness of originals) {
    const ref = witness.original;
    if (ref.version !== "household-economic-original/v1" || !householdFamilies.includes(ref.family) ||
        ![ref.publisherId, ref.sourceId, ref.revisionId, ref.digest, witness.source.id, witness.payer.id, witness.beneficiary].every(householdToken) ||
        !["person", "household", "organization", "account"].includes(witness.source.kind) ||
        !["person", "household", "organization", "account"].includes(witness.payer.kind)) d2Invalid("Invalid economic original reference");
    const authority = householdEconomicAuthorities.get(JSON.stringify([ref.family, ref.publisherId]));
    if (authority?.requiresPaidExpenseBinding &&
        (transaction.type !== "expense_settlement" || !/^[a-f0-9]{64}$/.test(paidExpenseBinding ?? "")))
      d2Invalid("Independent economic original requires paid expense proof v2");
    const qualified = authority?.qualify(ref, c, fsa === undefined ? undefined : "fsa_payroll");
    if (!qualified || !samePaymentValue(qualified.witness, witness) ||
        !samePaymentValue(qualified.context, c) || !samePaymentValue(qualified.transaction,
          ref.family === "payroll_health" && fsa ? fsa.original : transaction) ||
        ref.family === "wage" && !samePaymentValue(qualified.fsa, fsa?.reference) ||
        !samePaymentValue([...qualified.requiredFamilies].sort(), families))
      d2Invalid("Independent economic ORIGINAL missing, amended, withdrawn or journal changed");
    if (c.pensionRun !== undefined && (ref.family !== "pension" || !samePaymentValue(qualified!.pension, pension)))
      d2Invalid("Independent pension claim, payment, receipt or withholding changed");
    if (transaction.type === "expense_settlement") {
      const expense = freezePayment(qualified!.paidExpense);
      if (!expense) return d2Invalid("Independent paid VS2 expense ORIGINAL occurrence, period or recognition changed");
      if (checkExpense === undefined) validateQualifiedPaidExpense(expense, transaction, c, paidExpenseBinding);
      else checkExpense(expense);
    }
    if (nativeSource !== undefined && !samePaymentValue(qualified!.nativeSource, nativeSource))
      d2Invalid("Independent native plan/member or issuer/liability source identity changed");
    if (transaction.type === "payroll_income" && ref.family === "wage" && families.includes("payroll_health")) {
      const health = originals.find(row => row.original.family === "payroll_health")!.original;
      if (qualified!.payrollHealthPublisher?.publisherId !== health.publisherId ||
          qualified!.payrollHealthPublisher?.sourceId !== health.sourceId)
        d2Invalid("Wage publication names a different payroll health original");
    }
    if (transaction.type === "payroll_income" && ref.family === "payroll_health") {
      payrollHealth = qualified!.payrollHealth;
      const source = payrollHealth?.deduction.source;
      const wage = originals.find(row => row.original.family === "wage");
      if (!source || qualified!.bankOwnerId !== expectedPayrollBankOwnerId || source.householdId !== c.householdId || source.ownerId !== c.personId ||
          source.bankAccountId !== c.bankAccountId || source.transactionId !== transaction.id ||
          source.dueAt !== c.eventAt || wage?.source.kind !== "organization" ||
          wage.source.id !== source.employerId || witness.source.kind !== "organization" ||
          witness.source.id !== source.employerId || witness.beneficiary !== c.personId ||
          !currentCutoffCheck && (qualified!.payrollHealthCommitCutoff?.asOf !== c.asOf ||
            qualified!.payrollHealthCommitCutoff?.dataCutoff !== c.dataCutoff))
        d2Invalid("Composite health original differs from the employer wage and BANK");
    }
  }
  return payrollHealth;
};

/** Compare the exact old registration and its original commitment during
 * independent cold execution. Neither proof nor commitment is rewritten. */
export const legacyPaidExpenseReplayCommitments = (archived: D2PostedTransactionProof, regenerated: D2PostedTransactionProof) => {
  const old = archived.registration, next = regenerated.registration;
  if (archived.transaction.type !== "expense_settlement" || old.kind !== "household_domain" ||
      next.kind !== "household_domain" || old.evidence.version !== "household-domain-posting/v1" ||
      next.evidence.version !== "household-domain-posting/v2") return undefined;
  const { paidExpenseBinding: _binding, ...rest } = next.evidence;
  const projection: D2PostedTransactionProof = { ...regenerated,
    registration: { ...next, evidence: { ...rest, version: "household-domain-posting/v1" } } };
  if (!samePaymentValue(archived, projection)) return undefined;
  qualifyHouseholdPosting(archived.transaction, old.evidence);
  qualifyHouseholdPosting(regenerated.transaction, next.evidence);
  return { archived: d2PostingKey(archived), regenerated: d2PostingKey(regenerated) };
};
const nativeFamily = (r: D2PostingRegistration): NativeHouseholdPostingAttachment["family"] | undefined =>
  r.kind === "ssa_medicare_payment" ? "ssa" : r.kind === "retirement_cash_distribution" ? "retirement"
    : r.kind === "fsa_paid_reimbursement" ? "fsa" : r.kind === "card_interest_payment" ? "card" : undefined;
const householdBankOwner = (r: D2PostingRegistration): boolean =>
  r.kind === "household_domain" ? r.evidence.route.personOwnerId === undefined :
    r.nativeHousehold !== undefined && !(r.kind === "ssa_medicare_payment" && r.nativeHousehold.route?.personOwnerId !== undefined);
const postingBankOwnerId = (r: D2PostingRegistration): string => householdBankOwner(r) ? r.householdId : r.personId;
const bankRouteKind = (r: D2PostingRegistration): string | undefined =>
  r.kind === "household_domain" ? r.evidence.route.accountKind : r.nativeHousehold?.route?.accountKind;
const qualifyNativePosting = (tx: AccountingTransaction, a: NativeHouseholdPostingAttachment,
  family: NativeHouseholdPostingAttachment["family"], householdId: string, personId: string, bankAccountId: string,
  direction: "credit" | "debit", nonbank = false, context?: D2SettlementSourceContext,
  nativeSource?: NativeHouseholdOriginalSource, sourceQualifiedSsa = false): void => {
  a = freezePayment(a);
  const c = a.context;
  instant(c.asOf); instant(c.dataCutoff); instant(c.eventAt);
  // Reuse S1's compact canonical projection, including bounded original refs.
  const compact = compactHouseholdEvidence({ version: "household-domain-posting/v1", context: c,
    route: a.route ?? { version: "household-bank-route/v1", accountKind: "checking", publisherId: "unused",
      sourceId: "unused", revisionId: "unused", digest: "unused" }, originals: a.originals });
  const projected = { version: a.version, transactionId: a.transactionId, family: a.family, cashRole: a.cashRole,
    context: compact.context, ...(a.route === undefined ? {} : { route: compact.route }), originals: compact.originals };
  if (!samePaymentValue(a, projected) || a.version !== "native-household-posting/v1" ||
      a.transactionId !== tx.id || a.family !== family || a.cashRole !== (nonbank ? "nonbank" : "bank") ||
      c.householdId !== householdId || c.personId !== personId || c.bankAccountId !== bankAccountId ||
      c.direction !== direction || c.eventAt !== tx.date || c.dataCutoff > c.asOf ||
      ![c.runId, c.eventId, c.householdId, c.personId, c.bankAccountId].every(householdToken) ||
      context !== undefined && (context.asOf !== c.asOf || context.dataCutoff !== c.dataCutoff) ||
      !a.originals.some(w => w.original.family === family) || a.originals.some(w => w.beneficiary !== personId ||
        (w.original.family !== family && !(family === "ssa" && w.original.family === "medicare"))))
    d2Invalid("Native household attachment differs from actual native event, actor or source family");
  const cash = tx.legs.filter(l => l.type === "cash" && l.accountId === bankAccountId);
  if (nonbank) {
    if (a.route !== undefined || tx.legs.some(l => l.type === "cash")) d2Invalid("Issuer original must remain NONBANK");
  } else {
    const route = a.route;
    const zeroNet = family === "ssa" && tx.legs.every(l => l.type !== "cash") ||
      family === "retirement" && direction === "credit" && cash.length === 0;
    if (!route || route.version !== "household-bank-route/v1" ||
        route.personOwnerId !== undefined && !(sourceQualifiedSsa && family === "ssa" && direction === "credit" && route.personOwnerId === personId) ||
        !["checking", "savings"].includes(route.accountKind) ||
        ![route.publisherId, route.sourceId, route.revisionId, route.digest].every(householdToken) ||
        !householdBankRouteAuthority?.qualify(route, c) || !zeroNet && (cash.length !== 1 ||
        cash[0]!.posting !== (direction === "credit" ? "debit" : "credit") || !cash[0]!.amount.isPositive()))
      d2Invalid("Native BANK direction or independently qualified route missing");
  }
  if (tx.legs.some(l => !(l.amount instanceof Money) || l.amount.isNegative() || !l.amount.amount.fitsScale(l.amount.currency.minorUnitScale)))
    d2Invalid("Native household journal requires exact money");
  // The v3 payment validator qualifies both issuer originals through their
  // shared A1/C2 authority. The attachment still checks BANK independently.
  if (!sourceQualifiedSsa) qualifyHouseholdOriginals(tx, c, a.originals, nativeSource);
};
const qualifyNativeRegistration = (tx: AccountingTransaction, r: D2PostingRegistration, context?: D2SettlementSourceContext,
  sourceQualifiedSsa = false): void => {
  if (r.nativeHousehold === undefined) return;
  const family = nativeFamily(r) ?? d2Invalid("Unsupported native household family");
  const w = r.nativeHousehold.originals.find(o => o.original.family === family);
  if (!w || r.kind === "card_interest_payment" && (w.source.kind !== "organization" || w.source.id !== r.issuerId) ||
      r.kind === "fsa_paid_reimbursement" && (w.source.kind !== "organization" || w.source.id !== r.planId) ||
      r.kind === "retirement_cash_distribution" && (w.source.kind !== "account" || w.source.id !== r.distribution.sourceAccountId))
    d2Invalid("Native source party differs from original plan, issuer or retirement account");
  qualifyNativePosting(tx, r.nativeHousehold, family, r.householdId, r.personId, r.bankAccountId,
    family === "ssa" || family === "retirement" || family === "fsa" && r.role === "settlement" ? "credit" : "debit",
    family === "card" && r.role === "original", context, r.kind === "fsa_paid_reimbursement"
      ? { kind: r.kind, planId: r.planId, planYearId: r.planYearId, memberId: r.memberId, payeeId: r.payeeId,
        medicalReceiptId: r.medicalReceiptId, expensePaymentId: r.expensePaymentId }
      : r.kind === "card_interest_payment" ? { kind: r.kind, issuerId: r.issuerId, statementId: r.statementId, chargeId: r.chargeId, liabilityId: r.liabilityId } : undefined,
    sourceQualifiedSsa);
};
const isCompositePayrollPosting = (proof: D2PostedTransactionProof): boolean =>
  proof.transaction.type === "payroll_income" && proof.registration.kind === "household_domain" &&
  proof.registration.evidence.originals.some(witness => witness.original.family === "payroll_health");

const isS4Posting = (proof: D2PostedTransactionProof): boolean =>
  isCompositePayrollPosting(proof) ||
  proof.registration.kind === "household_domain" && (proof.registration.evidence.version === "household-domain-posting/v3" ||
    proof.registration.evidence.originals.some(witness => witness.original.family === "health_premium")) ||
  proof.registration.kind === "fsa_paid_reimbursement" && proof.registration.nativeHousehold !== undefined;

export const householdPayrollHealthPostingEvidence = (proof: D2PostedTransactionProof,
  current: D2SettlementSourceContext): HouseholdPayrollHealthEvidence | undefined => {
  if (!isCompositePayrollPosting(proof) || proof.registration.kind !== "household_domain") return undefined;
  return requalifyS4Posting(proof, current);
};

export function fsaPayrollPostingEvidence(state: AuthoritativeState, transactionId: string,
  current: D2SettlementSourceContext) {
  const posted = fsaPayrollContext(state, transactionId);
  if (!posted) return undefined;
  validateFsaRestrictedHistory(state);
  const archived = state.fsaRestrictedEvents?.[fsaEventKey(posted.evidence.fsa)];
  if (archived?.effect.kind !== "employee" || archived.effect.postingRef !== transactionId)
    return fsaInvalid("Posted paycheck has no actual FSA funding proof");
  const { context, fsa } = posted.evidence;
  const event = { ...context, asOf: current.asOf, dataCutoff: current.dataCutoff };
  const fresh = qualifyFsaRestrictedEvent(fsa, event, event);
  if (!fresh.payroll || !samePaymentValue(fresh.effect, archived.effect) ||
      !samePaymentValue(fresh.payroll.final, posted.archive.transaction))
    return fsaInvalid("Posted FSA payroll or basis changed");
  return { reference: fsa, payroll: fresh.payroll };
}

const requalifyS4Posting = (proof: D2PostedTransactionProof, current: D2SettlementSourceContext): HouseholdPayrollHealthEvidence | undefined => {
  const { registration, transaction } = proof;
  const qualify = <T>(historical: HouseholdBankEventContext,
    check: (event: HouseholdBankEventContext, currentCutoffCheck: boolean) => T): T => {
    const qualified = check(historical, false);
    if (historical.asOf !== current.asOf || historical.dataCutoff !== current.dataCutoff)
      check({ ...historical, asOf: current.asOf, dataCutoff: current.dataCutoff }, true);
    return qualified;
  };
  if (registration.kind === "household_domain") {
    const { evidence } = registration;
    return qualify(evidence.context, (context, currentCutoffCheck) =>
      qualifyHouseholdPosting(transaction, { ...evidence, context }, currentCutoffCheck));
  } else if (registration.kind === "fsa_paid_reimbursement" && registration.nativeHousehold) {
    const attachment = registration.nativeHousehold;
    qualify(attachment.context, context => qualifyNativeRegistration(transaction, {
      ...registration, nativeHousehold: { ...attachment, context },
    }));
  }
  return undefined;
};
const approvedNativeRegistrations = new WeakSet<D2PostingRegistration>();
const approvedRestrictedMedicalOriginals = new WeakSet<D2PostingRegistration>();
function observeCompactFsaMedicalPredecessor(state: AuthoritativeState, registration: D2PostingRegistration,
  context: D2SettlementSourceContext): void {
  if (registration.kind !== "fsa_paid_reimbursement") return;
  const history = fsaRestrictedIndexes.get(state);
  const scope = history?.bankScopes.get(fsaBankScopeKey(registration));
  const head = scope === undefined ? undefined : history?.plans.get(scope)?.head;
  if (head?.reference.version !== "fsa-restricted-original/v2") return;
  const payroll = head.effect.kind === "employee" ? fsaPayrollContext(state, head.effect.postingRef)?.evidence.context : undefined;
  requalifyFsaRestrictedProof(head, context, payroll);
}
export function applyRestrictedFsaMedicalOriginalAtomically(state: AuthoritativeState, transaction: AccountingTransaction,
  registration: D2PostingRegistration, context: D2SettlementSourceContext): void {
  const tx = freezePayment(transaction), r = freezePayment(registration);
  validateFsaRestrictedHistory(state);
  if (r.kind !== "fsa_paid_reimbursement" || r.role !== "original" || r.nativeHousehold ||
      !fsaRestrictedIndexes.get(state)?.bankScopes.has(fsaBankScopeKey(r)))
    return fsaInvalid("Restricted person BANK debit requires its active FSA plan");
  const proof: D2PostedTransactionProof = { schemaVersion: "d2-shared/posted-transaction/v1",
    writer: "applyAccountingTransactionAtomically/v1", registration: r, transaction: tx };
  observeCompactFsaMedicalPredecessor(state, r, context);
  const admit = () => personBankOriginalAuthorities.get("fsa_paid_reimbursement")?.(proof, context);
  const opening = admit();
  const cash = state.accounts[r.bankAccountId]?.cash;
  const debit = tx.legs.find(leg => leg.type === "cash");
  if (!(opening instanceof Money) || !cash?.equals(opening) || !debit || opening.compare(debit.amount) < 0)
    return fsaInvalid("Restricted medical debit requires the independent funded BANK opening");
  approvedRestrictedMedicalOriginals.add(r);
  const candidate = stageAccountingTransaction(state, tx, r);
  const observed = admit();
  if (!(observed instanceof Money) || !observed.equals(opening)) fsaInvalid("Restricted medical BANK original changed at commit");
  observeCompactFsaMedicalPredecessor(candidate, r, context);
  commitCandidate(state, candidate);
}
/** Original-only port for future FSA/issuer producers. Independent originals
 * must already exist; this helper never installs or echoes a publisher. */
export const applyNativeHouseholdOriginalAtomically = (state: AuthoritativeState, transaction: AccountingTransaction,
  registration: D2PostingRegistration, context: D2SettlementSourceContext): void => {
  const tx = freezePayment(transaction), r = freezePayment(registration);
  if (r.role !== "original" || !r.nativeHousehold || !["fsa_paid_reimbursement", "card_interest_payment"].includes(r.kind))
    d2Invalid("Native original port supports only original paid FSA and issuer card journals");
  if (r.kind === "fsa_paid_reimbursement" && state.fsaRestrictedEvents !== undefined) validateFsaRestrictedHistory(state);
  observeCompactFsaMedicalPredecessor(state, r, context);
  qualifyNativeRegistration(tx, r, context);
  const candidate = cloneAuthoritativeState(state);
  approvedNativeRegistrations.add(r);
  applyAccountingTransactionAtomically(candidate, tx, r);
  qualifyNativeRegistration(tx, r, context);
  observeCompactFsaMedicalPredecessor(candidate, r, context);
  commitCandidate(state, candidate);
};
/** Authenticate twice around the sole writer on an isolated candidate. A late
 * source failure leaves cash, proofs and all identities untouched. */
export const applyHouseholdDomainTransactionAtomically = (state: AuthoritativeState, transaction: AccountingTransaction,
  evidence: HouseholdDomainPostingEvidence): void => {
  assertMedicareWriterAdmission(state);
  commitCandidate(state, stageHouseholdDomainTransaction(state, transaction, evidence));
};

function stageHouseholdDomainTransaction(state: AuthoritativeState, transaction: AccountingTransaction,
  evidence: HouseholdDomainPostingEvidence, mixed?: MixedBankStage): AuthoritativeState {
  const tx = freezePayment(transaction), e = freezePayment(evidence), c = e.context;
  if (tx.type === "expense_settlement" && e.version !== "household-domain-posting/v2")
    d2Invalid("New paid expense writes require the complete original binding");
  if (e.version === "household-domain-posting/v4") {
    const bank = state.accounts[c.bankAccountId], amount = tx.legs[0]?.amount;
    if (!bank || !amount || !amount.currency.equals(bank.cash.currency) || bank.cash.compare(amount) >= 0)
      d2Invalid("Unfunded health premium requires an insufficient BANK balance at recognition");
  }
  qualifyMedicareBankPosting(tx, e, mixed?.source);
  const postingOpening = e.pension === undefined ? state : cloneAuthoritativeState(state);
  if (e.pension !== undefined) {
    for (const [kind, value] of [["claim", e.pension.claimId], ["payment", e.pension.paymentId], ["receipt", e.pension.receiptId]] as const)
      registerAuthoritativeIdentity(postingOpening.identities, "externalIdempotencyKeys", idempotencyKey(`pension:${kind}`, value));
    for (const credit of e.pension.withholding) ensureBenefitWithholdingPosition(postingOpening, c.bankAccountId, credit.jurisdiction, credit.taxYear);
    const gross = tx.legs.filter(leg => leg.type === "income" && leg.posting === "credit").reduce((sum, leg) => sum.plus(leg.amount), Money.zero(USD));
    const pensionClaimId = claimId(e.pension.claimId);
    const recognized = recognitionId(`pension-recognition:${e.pension.claimId}`);
    const settled = settlementId(`pension-settlement:${e.pension.receiptId}`);
    if (!gross.isPositive() || postingOpening.obligations[pensionClaimId] !== undefined) d2Invalid("Pension requires a unique positive gross claim");
    registerAuthoritativeIdentity(postingOpening.identities, "recognitionIds", recognized);
    registerAuthoritativeIdentity(postingOpening.identities, "settlementIds", settled);
    const right = createRight({ id: pensionClaimId, category: "pension_benefit_payable", originatingRecognitionId: recognized,
      economicOwnerId: c.personId, originalAmount: gross, recognizedAt: c.eventAt, dueAt: c.eventAt });
    postingOpening.obligations[pensionClaimId] = materializeClaimLifecycle({ ...right, outstandingAmount: Money.zero(gross.currency), settlementIds: [settled] });
  }
  const registration: D2PostingRegistration = { kind: "household_domain", role: "original",
    operationId: e.version === "household-domain-posting/v4" ? tx.id : c.eventId,
    householdId: c.householdId, personId: c.personId, bankAccountId: c.bankAccountId, evidence: e };
  approvedHouseholdRegistrations.add(registration);
  const candidate = stageAccountingTransaction(postingOpening, tx, registration, mixed);
  if (mixed === undefined) qualifyHouseholdPosting(tx, e);
  if (e.version === "household-domain-posting/v3") {
    const proof = candidate.fsaRestrictedEvents?.[fsaEventKey(e.fsa)] ?? fsaInvalid("Missing composed payroll proof");
    requalifyFsaRestrictedProof(proof, c, c);
  }
  return candidate;
}

/** Validate the exact independently issued BANK owner and full nonpartial
 * policy even if the expense will remain outstanding. */
export function validateHealthPremiumExpenseAdmission(state: AuthoritativeState, evidence: HouseholdDomainPostingEvidence,
  expected: HouseholdPaidExpenseOriginal, payerId: string, fundingPolicy: FundingPolicy): void {
  if (!isHealthPremiumExpenseEvidence(evidence)) return;
  const { context, route } = evidence;
  const bank = state.accounts[context.bankAccountId];
  if (!bank || bank.id !== context.bankAccountId || bank.ownerId !== (route.personOwnerId ?? context.householdId) ||
      bank.kind !== route.accountKind || context.personId !== payerId || fundingPolicy.allowPartial ||
      fundingPolicy.insufficientFundsBehavior !== "unfunded" || fundingPolicy.orderedSources.length !== 1 ||
      fundingPolicy.orderedSources[0]?.accountId !== bank.id ||
      expected.recognition.legs.some(leg => !leg.amount.currency.equals(bank.cash.currency) ||
        !leg.amount.amount.fitsScale(bank.cash.currency.minorUnitScale)))
    d2Invalid("Health premium BANK, payer or funding policy differs from its original");
  qualifyHouseholdPosting(expected.settlement, evidence);
}

interface RecurringExpenseOccurrence {
  readonly expenseId: DomainId<"expense">;
  readonly payerId: DomainId<"person"> | DomainId<"household">;
  readonly bankAccountId: AccountId;
  readonly payableId: LiabilityId;
  readonly occurrenceId: GeneratedOccurrenceKey;
  readonly at: Instant;
  readonly period: Period;
  readonly amount: Money;
  readonly provenance: ModelGeneratedFactProvenance;
  readonly traceRefs: readonly CalculationTraceRef[];
  readonly fundingPolicy: FundingPolicy;
  readonly recognitionProof?: "household-domain-posting/v4";
}

type QualifyRecurringExpense = (expected: HouseholdPaidExpenseOriginal) => HouseholdDomainPostingEvidence;

/** Ordinary VS2 works on a period candidate. Archive staging is private. */
export function postRecurringExpense(state: AuthoritativeState, input: RecurringExpenseOccurrence,
  qualify?: QualifyRecurringExpense) {
  assertMedicareWriterAdmission(state);
  const { state: candidate, ...posted } = transitionRecurringExpense(cloneAuthoritativeState(state), input, qualify);
  commitCandidate(state, candidate);
  return posted;
}

function transitionRecurringExpense(state: AuthoritativeState, input: RecurringExpenseOccurrence,
  qualify: QualifyRecurringExpense | undefined, mixed?: MixedBankStage) {
  const { expenseId, payerId, bankAccountId, payableId, occurrenceId, at, period, amount, provenance, traceRefs, fundingPolicy } = input;
  const recognitionKey = recognitionId(`recognition:expense:${expenseId}:${at}`);
  const obligationId = claimId(`obligation:${recognitionKey}`);
  const settlementKey = settlementId(`settlement:${obligationId}`);
  const journal = (id: string, type: string, legs: readonly AccountingLegDraft[]) =>
    createAccountingTransaction({ id: accountingTransactionId(id), date: at, type, traceRefs,
      legs: legs.map(leg => createAccountingLeg({ ...leg, traceRefs })) });
  const recognitionTransaction = journal(`tx:recognition:${recognitionKey}`, "expense_recognition", [
    { posting: "debit", type: "expense", amount }, { posting: "credit", type: "liability", amount, entityId: payableId },
  ]);
  const settlementJournal = (paid: Money, cash: readonly AccountingLegDraft[]) =>
    journal(`tx:${settlementKey}`, "expense_settlement", [{ posting: "debit", type: "liability", amount: paid, entityId: payableId }, ...cash]);
  const original = qualify === undefined ? undefined : {
    expenseId, occurrenceId, claimId: obligationId, period, recognition: recognitionTransaction,
    settlement: settlementJournal(amount, [{ posting: "credit", type: "cash", amount, accountId: bankAccountId, cashFlowClass: "operating" }]),
  };
  const evidence = original === undefined ? undefined : qualify!(original);
  if (evidence !== undefined) validateHealthPremiumExpenseAdmission(state, evidence, original!, payerId, fundingPolicy);
  if (input.recognitionProof !== undefined && (input.recognitionProof !== "household-domain-posting/v4" ||
      evidence === undefined || !isHealthPremiumExpenseEvidence(evidence)))
    recurringExpenseInvalid(expenseId, "Durable unpaid recognition requires a qualified health premium original");
  registerAuthoritativeIdentity(state.identities, "generatedOccurrenceKeys", occurrenceId);
  const recognition = createIndexedRecognitionFact({ id: recognitionKey, category: "recurring_expense", amount,
    recognizedAt: at, sourceOccurrenceKey: occurrenceId, provenance, traceRefs }, state.identities.recognitionIds);
  registerAuthoritativeIdentity(state.identities, "recognitionIds", recognition.id);
  const obligation = createObligation({ id: obligationId, category: "expense_payable", originatingRecognitionId: recognition.id,
    economicOwnerId: payerId, balanceEntityId: payableId, originalAmount: amount, recognizedAt: at, traceRefs },
  authoritativeClaimHistory(state));
  state.obligations[obligation.id] = obligation;
  const effectBase = { category: "recurring_expense" as const, amount, occurredAt: at, provenance, traceRefs };
  const effects = [
    createSemanticEffect({ ...effectBase, id: semanticEffectId(`effect:${recognition.id}`), kind: "recognition",
      sourceOccurrenceKey: occurrenceId, recognitionId: recognition.id }),
    createSemanticEffect({ ...effectBase, id: semanticEffectId(`effect:${obligation.id}`), kind: "claim",
      sourceOccurrenceKey: occurrenceId, recognitionId: recognition.id, claimId: obligation.id }),
  ];
  const healthPremium = evidence !== undefined && isHealthPremiumExpenseEvidence(evidence);
  if (!healthPremium) state = stageAccountingTransaction(state, recognitionTransaction, undefined, mixed);
  const proposal = createSettlementProposal({ id: settlementProposalId(`proposal:${obligation.id}`), claimId: obligation.id,
    requestedAmount: amount, requestedAt: at, fundingPolicyId: fundingPolicy.id, provenance, traceRefs }, obligation);
  const balances = mixed === undefined
    ? Object.fromEntries(Object.entries(state.accounts).map(([id, account]) => [id, account.cash]))
    : { [bankAccountId]: state.accounts[bankAccountId]!.cash };
  const funding = resolveFunding(proposal, obligation, fundingPolicy, balances, at);
  const unpaidEvidence = input.recognitionProof !== undefined && evidence !== undefined && !isAcceptedFundingResolution(funding)
    ? unfundedHealthPremiumEvidence(evidence, occurrenceId) : undefined;
  if (healthPremium) state = unpaidEvidence === undefined
    ? stageAccountingTransaction(state, recognitionTransaction, undefined, mixed)
    : stageHouseholdDomainTransaction(state, recognitionTransaction, unpaidEvidence);
  let settlement, settlementTransaction;
  if (isAcceptedFundingResolution(funding)) {
    settlement = createSettlement({ id: settlementKey, settledAt: at, provenance, traceRefs }, funding, obligation, state.identities.settlementIds);
    registerAuthoritativeIdentity(state.identities, "settlementIds", settlement.id);
    state.obligations[obligation.id] = applySettlement(obligation, settlement) as Obligation;
    effects.push(createSemanticEffect({ ...effectBase, amount: settlement.amount, id: semanticEffectId(`effect:${settlement.id}`),
      kind: "settlement", claimId: settlement.claimId, settlementId: settlement.id }));
    settlementTransaction = settlementJournal(settlement.amount, settlement.fundingAllocations.map((allocation): AccountingLegDraft =>
      ({ posting: "credit", type: "cash", amount: allocation.amount, accountId: allocation.accountId, cashFlowClass: "operating" })));
    if (evidence === undefined) state = stageAccountingTransaction(state, settlementTransaction);
    else {
      if (!settlement.amount.equals(amount) || !samePaymentValue(settlementTransaction, original!.settlement))
        recurringExpenseInvalid(expenseId, "Source-qualified expense settlement differs from its complete original");
      state = stageHouseholdDomainTransaction(state, settlementTransaction, evidence, mixed);
    }
  } else if (evidence !== undefined && !samePaymentValue(qualify!(original!), evidence)) {
    recurringExpenseInvalid(expenseId, "Unfunded expense source changed before recognition commit");
  }
  return { state, recognition, effects, proposal, funding, settlement, recognitionTransaction, settlementTransaction };
}

function recurringExpenseInvalid(expenseId: string, message: string): never {
  return failValidation({ severity: "error", code: issueCodes.verticalSlice2InputInvalid,
    message, entityType: "vertical_slice_2", fieldPath: `expenses.${expenseId}` });
}
export const assertD2PostedTransactionHistoryPreserved = (before: AuthoritativeState, after: AuthoritativeState): void => {
  const prior = d2PostingHistories.get(before)?.index ?? d2PostingIndex(before.d2PostedTransactions);
  for (const change of d2PostingIndex(after.d2PostedTransactions).changesSince(prior).changes)
    if (change.before !== undefined && (change.after === undefined || paymentValue(change.before) !== paymentValue(change.after)))
      d2Invalid("Committed posting archive is append-only");
};
/** Explicit sparse portable representation, sharing the execution index. */
export const d2PostedTransactionArchiveDelta = (state: AuthoritativeState, before: AuthoritativeState) => {
  const changes = d2PostingIndex(state.d2PostedTransactions).changesSince(d2PostingIndex(before.d2PostedTransactions)).changes
    .filter(c => c.before === undefined || c.after === undefined || paymentValue(c.before) !== paymentValue(c.after));
  return { present: state.d2PostedTransactions !== undefined,
    set: Object.fromEntries(changes.flatMap(c => c.after === undefined ? [] : [[c.key, c.after]])),
    remove: changes.flatMap(c => c.after === undefined ? [c.key] : []) };
};
const approvedFixedLoanRegistrations = new WeakSet<D2PostingRegistration>();

function qualifyFixedLoanPosting(tx: AccountingTransaction, e: FixedLoanPostingEvidence): void {
  if (!fixedLoanPostingAuthority?.(e, tx)) d2Invalid("Fixed loan lender or BANK original unavailable or changed");
}

function validateFixedLoanPosting(state: AuthoritativeState, tx: AccountingTransaction, r: Extract<D2PostingRegistration, { kind: "fixed_loan_original" }>): void {
  const e = r.evidence, c = e.context, k = e.classification;
  const prefix = e.family === "mortgage" ? "mortgage" : `${e.family}_loan`;
  const expectedVersion = e.original.version === "fixed-loan-original-reference/v2" ? "fixed-loan-posting/v2" : "fixed-loan-posting/v1";
  if (e.version !== expectedVersion || !["mortgage", "auto", "student"].includes(e.family) ||
      r.nativeHousehold !== undefined || r.operationId !== c.eventId || r.householdId !== c.householdId ||
      r.personId !== c.personId || r.bankAccountId !== c.bankAccountId || c.direction !== "debit" || tx.date !== c.eventAt ||
      !state.identities.generatedOccurrenceKeys.includes(e.occurrenceId) ||
      (k.kind !== "extra_principal" && c.eventId !== `liability-required:${e.loanId}:${e.occurrenceId}`) ||
      c.eventAt < e.period.start || c.eventAt >= e.period.end || c.dataCutoff > c.asOf ||
      !e.amount.currency.equals(USD) || !e.amount.amount.fitsScale(USD.minorUnitScale) || !e.amount.isPositive() ||
      !e.authorizedTotal.currency.equals(USD) || e.amount.compare(e.authorizedTotal) > 0)
    d2Invalid("Fixed loan posting does not match its run, owner or exact USD amount");
  const claim = state.obligations[e.claimId];
  const interest = k.kind === "interest_recognition" || k.kind === "interest_settlement";
  const category = interest ? `${prefix}_interest_payable` : k.kind === "extra_principal" ? `${prefix}_extra_principal_option` : `${prefix}_principal_due`;
  if (!claim || claim.balanceEntityId !== e.liabilityId || claim.economicOwnerId !== e.legalOwnerId ||
      claim.originatingRecognitionId !== e.recognitionId || claim.category !== category ||
      !state.identities.recognitionIds.includes(e.recognitionId) || !state.liabilities[e.liabilityId]?.balance.currency.equals(USD))
    return d2Invalid("Fixed loan posting claim or recognition differs from canonical state");
  const amount = e.amount;
  const liability = createAccountingLeg({ type: "liability", entityId: e.liabilityId,
    posting: k.kind === "interest_recognition" ? "credit" : "debit", amount });
  let expected: AccountingTransaction["legs"];
  let suffix: string;
  if (k.kind === "interest_recognition") {
    if (r.role !== "original" || claim.recognizedAt !== c.eventAt || !claim.originalAmount.equals(amount) ||
        tx.id !== `tx:recognition:${prefix}-interest:${e.loanId}:${c.eventAt}` ||
        claim.id !== `obligation:${prefix}-interest:${e.loanId}:${c.eventAt}` ||
        e.recognitionId !== `recognition:${prefix}-interest:${e.loanId}:${c.eventAt}`)
      return d2Invalid("Fixed loan interest recognition amount or date differs");
    expected = [createAccountingLeg({ type: "expense", posting: "debit", amount }), liability];
    suffix = "interest_recognition";
  } else {
    const bank = state.accounts[c.bankAccountId];
    const bankOwner = e.version === "fixed-loan-posting/v2" ? k.route.personOwnerId ?? c.householdId : c.householdId;
    const settlementId = k.kind === "extra_principal" ? `settlement:${claim.id}` : `settlement:${claim.id}:${c.eventAt}`;
    if ((e.version === "fixed-loan-posting/v2" ? typeof k.bankAuthorizationId !== "string" || k.bankAuthorizationId.length === 0
      : k.bankAuthorizationId !== undefined) || r.role !== "settlement" || bank?.id !== c.bankAccountId || bank.ownerId !== bankOwner ||
        bank.kind !== k.route.accountKind || (k.route.personOwnerId !== undefined &&
        (e.version === "fixed-loan-posting/v1" || k.route.personOwnerId !== c.personId)) || !bank.cash.currency.equals(USD) ||
        k.settlementId !== settlementId ||
        !claim.settlementIds.includes(k.settlementId) || !state.identities.settlementIds.includes(k.settlementId) ||
        (k.kind !== "extra_principal" && tx.id !== `tx:settlement:${prefix}-${interest ? "interest" : "principal"}:${claim.id}:${c.eventAt}`) ||
        amount.compare(claim.originalAmount.minus(claim.outstandingAmount)) > 0)
      return d2Invalid("Fixed loan settlement does not match the actual claim or household BANK");
    expected = [liability, createAccountingLeg({ type: "cash", posting: "credit", accountId: c.bankAccountId,
      cashFlowClass: interest ? "operating" : "financing", amount })];
    suffix = k.kind === "principal_settlement" ? "principal_payment" : k.kind;
  }
  if (tx.type !== `${prefix}_${suffix}` || paymentValue(tx.legs.map(({ traceRefs: _trace, ...leg }) => leg)) !== paymentValue(expected))
    d2Invalid("Fixed loan journal differs from the registered economic shape");
  qualifyFixedLoanPosting(tx, e);
}

export function applyFixedLoanOriginalPosting(state: AuthoritativeState, tx: AccountingTransaction, evidence: FixedLoanPostingEvidence): void {
  const c = evidence.context;
  const r: D2PostingRegistration = { kind: "fixed_loan_original", evidence, operationId: c.eventId,
    householdId: c.householdId, personId: c.personId, bankAccountId: c.bankAccountId,
    role: evidence.classification.kind === "interest_recognition" ? "original" : "settlement" };
  validateFixedLoanPosting(state, tx, r);
  if (r.role === "settlement" && state.accounts[c.bankAccountId]!.cash.compare(evidence.amount) < 0)
    d2Invalid("Fixed loan settlement BANK has insufficient funds");
  approvedFixedLoanRegistrations.add(r);
  applyAccountingTransactionAtomically(state, tx, r);
}

function validateUnfundedPremiumClaim(state: AuthoritativeState, tx: AccountingTransaction,
  evidence: Extract<HouseholdDomainPostingEvidence, { version: "household-domain-posting/v4" }>): void {
  const c = evidence.context;
  const claim = state.obligations[c.eventId.slice("settlement:".length)];
  const payable = tx.legs[1], amount = tx.legs[0]?.amount;
  if (!claim || claim.kind !== "obligation" || claim.category !== "expense_payable" || !amount ||
      claim.economicOwnerId !== c.personId || claim.recognizedAt !== tx.date ||
      claim.originatingRecognitionId !== tx.id.slice("tx:recognition:".length) ||
      payable?.type !== "liability" || claim.balanceEntityId !== payable.entityId ||
      !state.liabilities[payable.entityId]?.balance.currency.equals(amount.currency) ||
      state.liabilities[payable.entityId]!.balance.compare(amount) < 0 ||
      !claim.originalAmount.equals(amount) || !claim.outstandingAmount.equals(amount) || claim.settlementIds.length !== 0 ||
      !samePaymentValue(claim.traceRefs, tx.traceRefs) ||
      !state.identities.recognitionIds.includes(claim.originatingRecognitionId) ||
      !state.identities.generatedOccurrenceKeys.includes(evidence.occurrenceId) ||
      state.identities.settlementIds.includes(settlementId(c.eventId)) ||
      state.identities.postedTransactionIds.includes(accountingTransactionId(`tx:${c.eventId}`)) ||
      tx.legs.some(leg => !leg.amount.amount.fitsScale(amount.currency.minorUnitScale)))
    d2Invalid("Unfunded premium recognition lacks its original outstanding claim");
}

const validateD2Posting = (state: AuthoritativeState, key: string, proof: D2PostedTransactionProof,
  source?: ReturnType<typeof medicareMonthObservation>, helocOriginal?: (identities: HelocPostingOriginalIdentities) => void): boolean => {
  const { registration: r, transaction: tx } = proof;
  if (proof.schemaVersion !== "d2-shared/posted-transaction/v1" || proof.writer !== "applyAccountingTransactionAtomically/v1" ||
      key !== tx.id || !["original", "settlement"].includes(r.role) ||
      !["fsa_paid_reimbursement", "card_interest_payment", "retirement_cash_distribution", "education_529_cash", "education_529_roth", "workplace_cash_original", "ira_conversion_original", "heloc_phase_service", "payroll_health_deduction", "household_domain", "ssa_medicare_payment", "fixed_loan_original", "consumer_debt_original"].includes(r.kind)) d2Invalid("Invalid posting proof schema, writer or identity");
  if (r.kind === "ira_conversion_original") {
    assertBalanced(tx);
    validateIraConversionPosting(state, proof, r);
    return false;
  }
  if (r.kind === "workplace_cash_original") {
    assertBalanced(tx);
    validateWorkplaceCashPosting(state, proof, r);
    return false;
  }
  if (r.kind === "education_529_roth") {
    assertBalanced(tx);
    validateEducationRothPosting(state, proof, r);
    return false;
  }
  if (r.kind === "education_529_cash") {
    assertBalanced(tx);
    validateEducationCashPosting(state, proof, r);
    return false;
  }
  if (r.kind === "consumer_debt_original") {
    const identities = validateConsumerDebtPosting(state, tx, r);
    if (identities !== undefined) helocOriginal?.(identities);
    return false;
  }
  if (r.kind === "fixed_loan_original") {
    assertBalanced(tx);
    validateFixedLoanPosting(state, tx, r);
    return false;
  }
  const strings = [r.operationId, r.householdId, r.personId, r.bankAccountId, tx.id, tx.type,
    ...(r.kind === "fsa_paid_reimbursement" ? [r.planId, r.planYearId, r.memberId, r.payeeId, r.medicalReceiptId, r.expensePaymentId]
      : r.kind === "card_interest_payment" ? [r.issuerId, r.statementId, r.chargeId, r.liabilityId]
      : r.kind === "retirement_cash_distribution" ? [r.distribution.withdrawalId, r.distribution.authorizationId, r.distribution.sourceAccountId]
      : r.kind === "heloc_phase_service" ? [r.service.source.lineId, r.service.source.documentId, r.service.liabilityId]
      : r.kind === "household_domain" ? [r.evidence.context.runId, r.evidence.context.eventId]
      : r.kind === "ssa_medicare_payment" ? [r.paymentKey]
      : [r.deduction.source.incomeId, r.deduction.source.occurrenceId, r.deduction.source.claimId])];
  if (strings.some(s => typeof s !== "string" || !s.trim())) d2Invalid("Missing posting proof source/operation identity");
  instant(tx.date); assertBalanced(tx);
  let sourceQualifiedSsa = false;
  if (r.kind === "ssa_medicare_payment") {
    const payment = state.ssaMedicarePayments?.[r.paymentKey];
    if (!r.nativeHousehold || r.role !== "original" || r.operationId !== r.nativeHousehold.context.eventId ||
        !payment || (payment.version !== "ssa-medicare-payment/v3" && payment.version !== "ssa-medicare-payment/v4") ||
        paymentKey(payment.payable) !== r.paymentKey || !samePaymentValue(payment.nativeHousehold, r.nativeHousehold) ||
        !samePaymentValue(payment.transaction, tx) || tx.type !== "ssa_medicare_same_event")
      return d2Invalid("Native SSA posting must bind its actual payment");
    if (payment.version === "ssa-medicare-payment/v4" || isMixedSsaSource(payment.sourceInputs) ||
        isNativeSsaMedicareOriginalInput(payment.sourceInputs)) sourceQualifiedSsa = qualifySsaReceiptSources(state, payment, undefined, source);
  }
  const bank = state.accounts[r.bankAccountId];
  if (!bank) return d2Invalid("Posting proof BANK/owner missing");
  if (bank.ownerId !== postingBankOwnerId(r) || !["checking", "savings"].includes(bank.kind)) d2Invalid("Posting proof BANK/owner missing");
  if (r.nativeHousehold) {
    if (bank.id !== r.bankAccountId || (bankRouteKind(r) !== undefined && bank.kind !== bankRouteKind(r))) d2Invalid("Native BANK identity/kind changed");
    qualifyNativeRegistration(tx, r, undefined, sourceQualifiedSsa);
  }
  if (tx.legs.some(leg => !leg.amount.currency.equals(bank.cash.currency))) d2Invalid("Posting proof currency mismatch");
  const amount = tx.legs[0]!.amount;
  const cash = (posting: "debit" | "credit") => createAccountingLeg({ type: "cash", posting, amount, accountId: r.bankAccountId, cashFlowClass: "operating" });
  let expected: AccountingTransaction["legs"];
  if (r.kind === "household_domain") {
    const c = r.evidence.context;
    if (bank.id !== r.bankAccountId || bank.kind !== r.evidence.route.accountKind) d2Invalid("Household BANK identity/kind differs from original");
    if (r.role !== "original" || r.operationId !== (r.evidence.version === "household-domain-posting/v4" ? tx.id : c.eventId) || r.personId !== c.personId ||
        r.householdId !== c.householdId || r.bankAccountId !== c.bankAccountId) d2Invalid("Household route context differs");
    qualifyMedicareBankPosting(tx, r.evidence, source);
    if (r.evidence.pension !== undefined) {
      const pension = r.evidence.pension, claim = state.obligations[pension.claimId];
      const gross = tx.legs.filter(leg => leg.type === "income" && leg.posting === "credit").reduce((sum, leg) => sum.plus(leg.amount), Money.zero(USD));
      if (!(claim && claim.kind === "right" && claim.category === "pension_benefit_payable" && claim.economicOwnerId === c.personId &&
        claim.originatingRecognitionId === `pension-recognition:${pension.claimId}` && claim.recognizedAt === c.eventAt &&
        claim.originalAmount.equals(gross) && claim.outstandingAmount.isZero() && claim.settlementIds.length === 1 &&
        claim.settlementIds[0] === `pension-settlement:${pension.receiptId}`)) d2Invalid("Pension posting does not match its settled income right");
    }
    if (r.evidence.version === "household-domain-posting/v4") {
      validateUnfundedPremiumClaim(state, tx, r.evidence);
      return false;
    }
    const cashLegs = tx.legs.filter(leg => leg.type === "cash");
    if (tx.legs.some(leg => !(leg.amount instanceof Money) || leg.amount.isNegative() ||
        !leg.amount.amount.fitsScale(bank.cash.currency.minorUnitScale))) d2Invalid("Household journal requires exact currency units");
    // An independently signed paycheck may allocate all gross pay before
    // deposit. Its named BANK route still requires full qualification below.
    const families = r.evidence.originals.map(witness => witness.original.family).sort();
    const fullyAllocatedWage = cashLegs.length === 0 && tx.type === "payroll_income" &&
      c.direction === "credit" && (families.join(",") === "wage" || families.join(",") === "payroll_health,wage");
    const fullyAllocatedPension = cashLegs.length === 0 && tx.type === "pension_income" && r.evidence.pension !== undefined;
    if (!fullyAllocatedWage && !fullyAllocatedPension && (cashLegs.length !== 1 || cashLegs[0]!.accountId !== r.bankAccountId ||
        cashLegs[0]!.posting !== (c.direction === "credit" ? "debit" : "credit") || !cashLegs[0]!.amount.isPositive()))
      d2Invalid("Household route does not match actual BANK direction");
    // Mixed paid BANK already matched the entire independently owned journal.
    if (source !== undefined && r.evidence.version === "household-domain-posting/v2" &&
        r.evidence.originals[0]?.original.family === "medicare") return sourceQualifiedSsa;
    expected = tx.legs.map(({ traceRefs: _trace, ...leg }) => leg) as AccountingTransaction["legs"];
  } else if (r.kind === "ssa_medicare_payment") {
    if (source !== undefined && state.ssaMedicarePayments?.[r.paymentKey]?.version === "ssa-medicare-payment/v4") return sourceQualifiedSsa;
    expected = tx.legs.map(({ traceRefs: _trace, ...leg }) => leg) as AccountingTransaction["legs"];
  } else if (r.kind === "fsa_paid_reimbursement") expected = r.role === "original"
    ? [createAccountingLeg({ type: "expense", posting: "debit", amount }), cash("credit")]
    : [cash("debit"), createAccountingLeg({ type: "expense", posting: "credit", amount })];
  else if (r.kind === "card_interest_payment") {
    const liability = state.liabilities[r.liabilityId];
    if (!liability || !liability.balance.currency.equals(amount.currency)) d2Invalid("Posting proof liability missing");
    expected = r.role === "original"
      ? [createAccountingLeg({ type: "expense", posting: "debit", amount }), createAccountingLeg({ type: "liability", posting: "credit", entityId: r.liabilityId, amount })]
      : [createAccountingLeg({ type: "liability", posting: "debit", entityId: r.liabilityId, amount }), cash("credit")];
  } else if (r.kind === "heloc_phase_service") {
    validateD2Receipt(state, r.service.id, r.service);
    const expectedRegistration = d2SettlementPostingRegistration(r.service, r.role);
    if (paymentValue(r) !== paymentValue(expectedRegistration)) d2Invalid("HELOC posting source binding differs");
    const journal = r.role === "original" ? r.service.originalTransaction : r.service.paymentTransaction;
    if (paymentValue(tx) !== paymentValue(journal)) d2Invalid("HELOC posting differs from original signed journal");
    expected = journal.legs.map(({ traceRefs: _trace, ...leg }) => leg) as AccountingTransaction["legs"];
  } else if (r.kind === "payroll_health_deduction") {
    validatePayrollHealthPosting(state, proof);
    expected = tx.legs.map(({ traceRefs: _trace, ...leg }) => leg) as AccountingTransaction["legs"];
  } else {
    const d = r.distribution;
    validateRetirementDistribution(state, key, d);
    if (paymentValue(r.nativeHousehold) !== paymentValue(d.nativeHousehold)) d2Invalid("Retirement native route differs");
    if (r.role !== "original" || r.operationId !== d.operationId || r.householdId !== d.householdId ||
        r.personId !== d.personId || r.bankAccountId !== d.destinationAccountId || tx.date !== d.effectiveAt ||
        tx.type !== "retirement_cash_transfer") d2Invalid("Retirement posting registration differs from distribution");
    expected = retirementTransaction(d).legs;
  }
  if (paymentValue(tx.legs.map(({ traceRefs: _trace, ...leg }) => leg)) !== paymentValue(expected))
    d2Invalid("Posting proof is outside the registered D2 signed economic shape");
  return sourceQualifiedSsa;
};
/** Cold imports validate the whole proof once; candidates check only appended
 * AVL paths and changed identity/resource paths. No forecast-month ledger scan. */
export const validateD2PostedTransactions = (state: AuthoritativeState): void => {
  validateD2PostingHistory(state);
};

function validateD2PostingHistory(state: AuthoritativeState, source?: ReturnType<typeof medicareMonthObservation>): void {
  const previous = d2PostingHistories.get(state), index = d2PostingIndex(state.d2PostedTransactions);
  const inventory = previous?.inventory.fork() ?? new PersistentStringIndex<string>();
  const bindings = previous?.bindings.fork() ?? new PersistentStringIndex<D2PostingRegistration & { readonly currency: Currency }>();
  const sources = previous?.sources.fork() ?? new PersistentStringIndex<D2PostingRegistration>();
  const sourceProofs = previous?.sourceProofs.fork() ?? new PersistentStringIndex<D2PostedTransactionProof>();
  let hasPensionClaims = previous?.pensionClaimRoot !== undefined;
  const consumerBankEvents = previous?.consumerBankEvents.fork() ?? new PersistentStringIndex<string>();
  const consumerIssuerAuthorizations = previous?.consumerIssuerAuthorizations.fork() ?? new PersistentStringIndex<string>();
  const helocPrincipalCounts = previous?.helocPrincipalCounts.fork() ?? new PersistentStringIndex<number>();
  const helocPrincipalPrefixes = previous?.helocPrincipalPrefixes.fork() ?? new PersistentStringIndex<HelocPrincipalPrefix>();
  const helocJournalFrontiers = previous?.helocJournalFrontiers.fork() ?? new PersistentStringIndex<{ readonly ordinal: number; readonly date: Instant }>();
  const helocJournalIdentities = previous?.helocJournalIdentities.fork() ??
    new PersistentStringIndex<{ readonly owner: string; readonly ordered: boolean }>();
  type PrincipalProof = D2PostedTransactionProof & {
    readonly registration: Extract<D2PostingRegistration, { kind: "consumer_debt_original" }>;
  };
  const principalDeltas = new Map<AccountingTransactionId, PrincipalProof>();
  const orderedHelocDeltas: PrincipalProof[] = [];
  const indexHelocIdentities = ({ transaction, registration }: PrincipalProof, original: HelocPostingOriginalIdentities) => {
    const e = registration.evidence, { binding } = e.query;
    const ordered = registration.helocJournalOrdinal !== undefined;
    const occurrence = [original.serviceClaimId, e.query.eventAt];
    const settlement = e.claim?.settlementId ?? e.principalSettlementId;
    const roles: readonly (readonly [string | undefined, string])[] = [
      [transaction.id, transaction.id], [transaction.id === e.eventId ? undefined : e.eventId, transaction.id],
      [e.issuerAuthorizationId, transaction.id], [e.bank?.authorizationId, transaction.id], [original.fundingId, transaction.id],
      [original.serviceClaimId, JSON.stringify(["service", occurrence])],
      [e.claim?.claimId === original.serviceClaimId ? undefined : e.claim?.claimId, JSON.stringify(["charge", occurrence])],
      [settlement !== undefined && String(settlement) === transaction.id ? undefined : settlement, transaction.id],
    ];
    const local = new Set<string>();
    for (const [value, owner] of roles) {
      if (value === undefined) continue;
      const key = JSON.stringify([binding.issuerId, binding.issuerAccountId, value]);
      const existing = helocJournalIdentities.get(key);
      if ((ordered && local.has(value)) || (existing !== undefined && (ordered || existing.ordered) && existing.owner !== owner))
        d2Invalid("HELOC posting, operation, claim or funding identity reused");
      local.add(value);
      // Multiple legacy owners remain admissible under their existing codec.
      // An ambiguous inherited identifier is unavailable to an ordered row.
      helocJournalIdentities.set(key, { owner: existing !== undefined && existing.owner !== owner ? "" : owner,
        ordered: ordered || existing?.ordered === true });
    }
  };
  const compactServices: D2PostedTransactionProof[] = [];
  const consumerClaimTotals = previous?.consumerClaimTotals.fork() ?? new PersistentStringIndex<{
    readonly recognized: boolean; readonly settled: Money; readonly settlements: number;
  }>();
  const changedConsumerClaims = new Set<string>();
  let consumerProofVisits = 0;
  let fixedLoanProofVisits = 0;
  const cardRefundTotals = previous?.cardRefundTotals.fork() ?? new PersistentStringIndex<Money>();
  const s4Proofs = previous?.s4Proofs.fork() ?? new PersistentStringIndex<D2PostedTransactionProof>();
  const unfundedPremiumTotals = previous?.unfundedPremiumTotals.fork() ?? new PersistentStringIndex<Money>();
  const payrollIntervals = previous?.payrollIntervals.fork() ?? new PersistentStringIndex<IndexNode<PayrollPostingInterval>>();
  const fixedLoanTotals = previous?.fixedLoanTotals.fork() ?? new PersistentStringIndex<{ readonly amount: Money; readonly inventoryDigest: string }>();
  const fsaPaidOriginals = previous?.fsaPaidOriginals.fork() ??
    new PersistentStringIndex<FsaPaidHistory>();
  const fsaDeposits = previous?.fsaDeposits.fork() ?? new PersistentStringIndex<number>();
  const priorIds = previous === undefined ? undefined : identityIndexes.get(previous.identities), nextIds = identityIndexes.get(state.identities);
  const checkIds = (proof: D2PostedTransactionProof, commitment = d2PostingKey(proof)): void => {
    if (!state.identities.postedTransactionIds.includes(proof.transaction.id) ||
        !state.identities.externalIdempotencyKeys.includes(commitment)) d2Invalid("Orphan posting proof lacks canonical commit identities");
  };
  for (const change of index.changesSince(previous?.index ?? new PersistentStringIndex<object>()).changes) {
    if (change.before !== undefined) {
      if (change.after === undefined || paymentValue(change.before) !== paymentValue(change.after)) d2Invalid("Posting proof history changed");
      continue;
    }
    const proof = state.d2PostedTransactions?.[accountingTransactionId(change.key)] ?? d2Invalid("Missing posting proof");
    if (proof.registration.kind === "household_domain" && proof.registration.evidence.version === "household-domain-posting/v3" &&
        !state.fsaRestrictedEvents?.[fsaEventKey(proof.registration.evidence.fsa)])
      fsaInvalid("Composed paycheck is missing its restricted funding history");
    // A cold archive has no trusted structural ancestry. Re-read independently
    // before accepting its first roots; warm appends use the writer's final
    // source check instead of scanning previously committed events.
    const cold = previous === undefined || nativeCheckpointImports.has(state);
    const sourceQualifiedSsa = validateD2Posting(state, change.key, proof, source, identities => {
      if (proof.registration.kind === "consumer_debt_original") indexHelocIdentities({ ...proof, registration: proof.registration }, identities);
    });
    const commitment = d2PostingKey(proof);
    checkIds(proof, commitment);
    if (proof.registration.kind === "education_529_cash" || proof.registration.kind === "education_529_roth" || proof.registration.kind === "workplace_cash_original" || proof.registration.kind === "ira_conversion_original") {
      const registration = proof.registration;
      const keys = registration.kind === "workplace_cash_original" ? workplaceCashKeys(registration.workplace) :
        registration.kind === "ira_conversion_original" ? iraConversionKeys(registration.conversion) :
        educationPostingKeys(registration.kind === "education_529_cash" ? registration.education.selection : registration.education.selection.binding);
      for (const key of keys) {
        if (sources.has(key) || !state.identities.externalIdempotencyKeys.includes(key)) d2Invalid("Duplicate or missing education distribution identity");
        sources.set(key, proof.registration);
      }
      if (cold) {
        if (registration.kind === "education_529_cash") observeEducationCashPosting(registration.education, registration.education.run);
        else if (registration.kind === "education_529_roth") observeEducationRothPosting(registration.education, registration.education.run);
        else if (registration.kind === "workplace_cash_original") observeWorkplaceCashPosting(registration.workplace, proof.transaction, registration.workplace.run);
        else observeIraConversionPosting(registration.conversion, registration.conversion.run);
      }
      sourceProofs.set(proof.transaction.id, proof);
      // Only an owned-BANK 529 distribution has a BANK reference to index.
      if (registration.kind !== "education_529_cash" || registration.education.institution !== undefined) {
        inventory.set(commitment, proof.transaction.id);
        continue;
      }
    }
    if (cold) {
      // The SSA proof just requalified both original owners above.
      if (proof.registration.nativeHousehold && !sourceQualifiedSsa) {
        if (proof.registration.kind === "retirement_cash_distribution" &&
            qualifyRetirement(proof.registration.distribution, proof.registration.nativeHousehold.context).status !== "qualified")
          d2Invalid("Native retirement source unavailable on cold import");
        qualifyNativeRegistration(proof.transaction, proof.registration);
        if (proof.registration.kind === "retirement_cash_distribution" &&
            qualifyRetirement(proof.registration.distribution, proof.registration.nativeHousehold.context).status !== "qualified")
          d2Invalid("Native retirement source unavailable on cold import");
      }
    }
    if (proof.registration.nativeHousehold || proof.registration.kind === "heloc_phase_service" || proof.registration.kind === "payroll_health_deduction" || proof.registration.kind === "household_domain" || proof.registration.kind === "fixed_loan_original" || proof.registration.kind === "consumer_debt_original" || personBankOriginalKind(proof) !== undefined)
      sourceProofs.set(proof.transaction.id, proof);
    if (isS4Posting(proof)) s4Proofs.set(proof.transaction.id, proof);
    inventory.set(commitment, proof.transaction.id);
    const r = proof.registration;
    if (r.kind === "household_domain" && r.evidence.pension !== undefined) {
      hasPensionClaims = true;
      const pension = r.evidence.pension;
      for (const [kind, value] of [["claim", pension.claimId], ["payment", pension.paymentId], ["receipt", pension.receiptId]] as const) {
        const key = idempotencyKey(`pension:${kind}`, value);
        if (sources.has(key) || !state.identities.externalIdempotencyKeys.includes(key)) d2Invalid("Duplicate or missing pension posting identity");
        sources.set(key, r);
      }
    }
    if (r.kind === "household_domain" && r.evidence.version === "household-domain-posting/v4") {
      const payable = proof.transaction.legs[1];
      if (payable?.type !== "liability") return d2Invalid("Unfunded premium proof requires its original payable");
      const prior = unfundedPremiumTotals.get(payable.entityId);
      unfundedPremiumTotals.set(payable.entityId, prior === undefined ? payable.amount : prior.plus(payable.amount));
    }
    if (r.kind === "consumer_debt_original" && r.evidence.bank !== undefined) {
      const e = r.evidence;
      const key = JSON.stringify([e.query.binding.bank.publisherId, r.evidence.bank.authorizationId]);
      if (consumerBankEvents.has(key)) d2Invalid("Consumer debt BANK authorization reused");
      consumerBankEvents.set(key, JSON.stringify(["consumer_debt_original", proof.transaction.id]));
    }
    if (r.kind === "consumer_debt_original") {
      consumerProofVisits++;
      const e = r.evidence, { binding } = e.query;
      const key = JSON.stringify([r.kind, binding.issuer.publisherId, binding.issuerAccountId, e.eventId]);
      if (sources.has(key)) d2Invalid("Consumer debt original reused");
      sources.set(key, r);
      if (e.issuerAuthorizationId !== undefined) {
        const authorizationKey = JSON.stringify([binding.issuerId, binding.issuerAccountId, e.issuerAuthorizationId]);
        if (consumerIssuerAuthorizations.has(authorizationKey)) d2Invalid("Consumer debt issuer authorization reused");
        consumerIssuerAuthorizations.set(authorizationKey, proof.transaction.id);
      }
      if (helocPrincipalLeg(proof.transaction, e)) principalDeltas.set(proof.transaction.id, { ...proof, registration: r });
      if (r.helocJournalOrdinal !== undefined) orderedHelocDeltas.push({ ...proof, registration: r });
      if (e.helocPrincipalPrefix !== undefined) compactServices.push(proof);
      const allocations = e.cardChargeSettlements ?? (e.claim === undefined ? [] : [e.claim]);
      for (const claim of allocations) {
        const prior = consumerClaimTotals.get(claim.claimId) ?? { recognized: false, settled: Money.zero(USD), settlements: 0 };
        if (r.role === "original") {
          if (prior.recognized) d2Invalid("Consumer debt claim original appears more than once");
          consumerClaimTotals.set(claim.claimId, { ...prior, recognized: true });
        } else {
          const settled = claim.settledAmount ?? proof.transaction.legs.find(leg =>
            leg.type === "liability" && leg.entityId === (e.chargeLiabilityId ?? e.liabilityId))?.amount ?? d2Invalid("Consumer debt claim allocation missing");
          consumerClaimTotals.set(claim.claimId, { ...prior, settled: prior.settled.plus(settled), settlements: prior.settlements + 1 });
        }
        changedConsumerClaims.add(claim.claimId);
      }
      if (e.cardRecognition?.kind === "refund") {
        const purchaseId = e.priorTransactionId!;
        const purchase = state.d2PostedTransactions?.[purchaseId];
        if (purchase?.registration.kind !== "consumer_debt_original" || purchase.registration.evidence.cardRecognition?.kind !== "purchase" ||
            purchase.registration.evidence.query.binding.issuerId !== binding.issuerId ||
            purchase.registration.evidence.query.binding.issuerAccountId !== binding.issuerAccountId)
          return d2Invalid("Card refund requires the preceding canonical issuer purchase");
        const refunded = (cardRefundTotals.get(purchaseId) ?? Money.zero(USD)).plus(proof.transaction.legs[0]!.amount);
        if (refunded.compare(purchase.transaction.legs[0]!.amount) > 0) d2Invalid("Card refund exceeds the unreversed original expense");
        cardRefundTotals.set(purchaseId, refunded);
      }
      continue;
    }
    if (r.kind === "fixed_loan_original") {
      fixedLoanProofVisits++;
      const e = r.evidence, k = e.classification;
      if (k.kind !== "interest_recognition" && k.bankAuthorizationId !== undefined) {
        const key = JSON.stringify([k.route.publisherId, k.bankAuthorizationId]);
        // One independently authorized required debit can fund multiple canonical claim legs.
        const debit = JSON.stringify([r.kind, e.context.runId, e.context.eventId, e.context.eventAt]);
        const prior = consumerBankEvents.get(key);
        if (prior !== undefined && prior !== debit) d2Invalid("Fixed loan BANK authorization reused for a different debit");
        consumerBankEvents.set(key, debit);
      }
      const postingKey = JSON.stringify([r.kind, e.context.runId, e.context.scenarioId, e.loanId, e.context.eventAt,
        k.kind === "interest_recognition" ? e.recognitionId : k.settlementId]);
      if (sources.has(postingKey)) d2Invalid("Fixed loan recognition or settlement proof reused");
      sources.set(postingKey, r);
      const occurrence = JSON.stringify([e.original.publisherId, e.original.contractSourceId, e.context.eventAt]);
      const earlier = fixedLoanTotals.get(occurrence);
      if (earlier && earlier.inventoryDigest !== e.inventoryDigest) d2Invalid("Fixed loan original changed across postings in the same occurrence");
      if (!earlier) fixedLoanTotals.set(occurrence, { amount: Money.zero(USD), inventoryDigest: e.inventoryDigest });
      const amountKey = `${occurrence}:${k.kind}`;
      const prior = fixedLoanTotals.get(amountKey);
      const amount = prior ? prior.amount.plus(e.amount) : e.amount;
      if (prior && prior.inventoryDigest !== e.inventoryDigest || amount.compare(e.authorizedTotal) > 0)
        d2Invalid("Fixed loan occurrence reused or exceeds its authorized journal amount");
      fixedLoanTotals.set(amountKey, { amount, inventoryDigest: e.inventoryDigest });
      continue;
    }
    const bankKey = `bank:${r.bankAccountId}`, priorBank = bindings.get(bankKey);
    const sourceKeys = r.kind === "fsa_paid_reimbursement"
      ? [JSON.stringify([r.kind, "medical", r.medicalReceiptId]), JSON.stringify([r.kind, "expense", r.expensePaymentId])]
      : r.kind === "card_interest_payment" ? [JSON.stringify([r.kind, r.issuerId, r.chargeId])]
      : r.kind === "retirement_cash_distribution" ? [JSON.stringify([r.kind, r.distribution.withdrawalId]), JSON.stringify([r.kind, r.distribution.authorizationId])]
      : r.kind === "heloc_phase_service" ? [JSON.stringify([r.kind, r.service.source.issuerId, r.service.source.lineId, r.service.source.periodStart, r.service.source.periodEnd]),
        JSON.stringify([r.kind, "approval", r.service.source.sourceApprovalId]), JSON.stringify([r.kind, "debit", r.service.source.bankDebitId])]
      : r.kind === "household_domain" ? [JSON.stringify([r.kind, r.householdId, r.evidence.context.eventId])]
      : r.kind === "ssa_medicare_payment" ? [JSON.stringify([r.kind, r.paymentKey])]
      : r.kind === "payroll_health_deduction" ? [JSON.stringify([r.kind, "wage", r.deduction.source.incomeId, r.deduction.source.occurrenceId]),
        JSON.stringify([r.kind, "claim", r.deduction.source.claimId])] : [];
    // Check the archived posting after establishing its journal and identity
    // binding. A mixed Medicare observation seals the exact paid proof again
    // at release, after the independent expected-due checks.
    const health = r.kind === "household_domain" ? qualifyMedicareBankPosting(proof.transaction, r.evidence, source) : undefined;
    if (health) {
      sourceKeys.push(JSON.stringify(["payroll_health_deduction", "claim", health.deduction.source.claimId]));
      appendPayrollInterval(payrollIntervals, payrollInterval(proof, health.deduction.source, health.memberIds));
    } else if (r.kind === "payroll_health_deduction") {
      appendPayrollInterval(payrollIntervals, payrollInterval(proof, r.deduction.source));
    }
    for (const sourceKey of sourceKeys) {
      const prior = sources.get(sourceKey);
      const { role: _role, operationId: _operation, nativeHousehold: attachment, ...binding } = r;
      if (prior !== undefined) {
        const { role: _priorRole, operationId: _priorOperation, nativeHousehold: priorAttachment, ...priorBinding } = prior;
        if ((attachment === undefined) !== (priorAttachment === undefined) || paymentValue(binding) !== paymentValue(priorBinding)) d2Invalid("Archived original/settlement source rebound");
      }
      if (sources.has(`${sourceKey}:${r.role}`)) d2Invalid("Original source or settlement posting reused");
      sources.set(sourceKey, r); sources.set(`${sourceKey}:${r.role}`, r);
    }
    if (r.kind === "fsa_paid_reimbursement") {
      const scope = fsaBankScopeKey(r);
      if (r.role === "original") {
        const priorPaid = fsaPaidOriginals.get(scope);
        const paid = priorPaid?.byId.fork() ?? new PersistentStringIndex<FsaPaidOriginal>();
        const paidTimes = priorPaid?.byTime.fork() ?? new PersistentStringIndex<string>();
        if (paid.has(r.expensePaymentId)) fsaInvalid("Paid medical original identity reused");
        paid.set(r.expensePaymentId, { at: proof.transaction.date, original: { expensePaymentId: r.expensePaymentId,
          receiptId: r.medicalReceiptId, memberId: r.memberId, payeeId: r.payeeId,
          paidAt: proof.transaction.date.slice(0, 10), amount: proof.transaction.legs[0]!.amount } });
        paidTimes.set(`${proof.transaction.date}/${r.expensePaymentId}`, r.expensePaymentId);
        fsaPaidOriginals.set(scope, { byId: paid, byTime: paidTimes });
      } else fsaDeposits.set(scope, (fsaDeposits.get(scope) ?? 0) + 1);
    }
    if (priorBank !== undefined && (householdBankOwner(priorBank) !== householdBankOwner(r) ||
        postingBankOwnerId(priorBank) !== postingBankOwnerId(r) || priorBank.householdId !== r.householdId ||
        (bankRouteKind(r) !== undefined && bankRouteKind(priorBank) !== undefined && bankRouteKind(priorBank) !== bankRouteKind(r)) ||
        !priorBank.currency.equals(proof.transaction.legs[0]!.amount.currency)))
      d2Invalid("Archived BANK owner/household rebound");
    // Preserve an authenticated account kind across postings with no BANK pin.
    if (!priorBank || bankRouteKind(r) !== undefined ||
        (bankRouteKind(priorBank) === undefined && r.nativeHousehold?.cashRole !== "nonbank"))
      bindings.set(bankKey, { ...r, currency: proof.transaction.legs[0]!.amount.currency });
    if (r.kind === "card_interest_payment" || r.kind === "heloc_phase_service") {
      const liabilityId = r.kind === "card_interest_payment" ? r.liabilityId : r.service.liabilityId;
      const issuerId = r.kind === "card_interest_payment" ? r.issuerId : r.service.source.issuerId;
      const liabilityKey = `liability:${liabilityId}`, prior = bindings.get(liabilityKey);
      const priorIssuer = prior?.kind === "card_interest_payment" ? prior.issuerId : prior?.kind === "heloc_phase_service" ? prior.service.source.issuerId : undefined;
      if (prior !== undefined && (prior.kind !== r.kind || priorIssuer !== issuerId || prior.personId !== r.personId || prior.householdId !== r.householdId ||
          (r.kind === "heloc_phase_service" && prior.kind === "heloc_phase_service" &&
            (prior.service.source.lineId !== r.service.source.lineId || prior.service.liabilityId !== r.service.liabilityId)) ||
          !prior.currency.equals(proof.transaction.legs[0]!.amount.currency)))
        d2Invalid("Archived liability issuer/owner rebound");
      bindings.set(liabilityKey, { ...r, currency: proof.transaction.legs[0]!.amount.currency });
      if (r.kind === "heloc_phase_service" && r.service.chargeLiabilityId !== null) {
        const chargeKey = `liability:${r.service.chargeLiabilityId}`, old = bindings.get(chargeKey);
        if (old !== undefined && (old.kind !== "heloc_phase_service" || old.service.liabilityId !== r.service.liabilityId ||
            old.service.chargeLiabilityId !== r.service.chargeLiabilityId || old.personId !== r.personId || old.householdId !== r.householdId))
          d2Invalid("HELOC temporary payable cannot alias another principal or source");
        bindings.set(chargeKey, { ...r, currency: proof.transaction.legs[0]!.amount.currency });
      }
    }
  }
  if (priorIds !== undefined && nextIds !== undefined) {
    for (const change of nextIds.postedTransactionIds.changesSince(priorIds.postedTransactionIds).changes)
      if (change.before !== undefined && change.after === undefined && index.has(change.key)) d2Invalid("Archived posting identity removed");
    for (const change of nextIds.externalIdempotencyKeys.changesSince(priorIds.externalIdempotencyKeys).changes)
      if (change.before !== undefined && change.after === undefined && (inventory.has(change.key) || sources.has(change.key))) d2Invalid("Posting commitment identity removed");
  } else if (previous !== undefined && previous.identities !== state.identities)
    for (const proof of Object.values(state.d2PostedTransactions ?? {})) checkIds(proof);
  const prefix = idempotencyKey("d2-shared:posted-proof", "sentinel").slice(0, -"8:sentinel".length);
  const added = priorIds !== undefined && nextIds !== undefined
    ? nextIds.externalIdempotencyKeys.changesSince(priorIds.externalIdempotencyKeys).changes.flatMap(c => c.after === undefined ? [] : [c.after])
    : state.identities.externalIdempotencyKeys;
  for (const id of added) if (id.startsWith(prefix) && !inventory.has(id)) d2Invalid("Posting commitment exists without its archive");
  const changedKeys = (record: object): Iterable<string> => indexedRecords.get(record)?.dirty ?? Object.keys(record);
  if (unfundedPremiumTotals.size > 0 && state.d2PostedTransactions !== undefined) for (const key of changedKeys(state.obligations)) {
    if (!key.startsWith("obligation:")) continue;
    const proof = state.d2PostedTransactions[accountingTransactionId(`tx:recognition:${key.slice("obligation:".length)}`)];
    if (proof?.registration.kind === "household_domain" && proof.registration.evidence.version === "household-domain-posting/v4")
      validateUnfundedPremiumClaim(state, proof.transaction, proof.registration.evidence);
  }
  for (const key of changedKeys(state.accounts)) {
    const r = bindings.get(`bank:${key}`), bank = state.accounts[key];
    if (r !== undefined && (!bank || bank.ownerId !== postingBankOwnerId(r) ||
        !["checking", "savings"].includes(bank.kind) || (bankRouteKind(r) !== undefined && bank.kind !== bankRouteKind(r)) ||
        ((householdBankOwner(r) || bankRouteKind(r) !== undefined) && bank.id !== r.bankAccountId) ||
        !bank.cash.currency.equals(r.currency))) d2Invalid("Archived BANK reference changed");
  }
  for (const key of changedKeys(state.liabilities)) {
    const unpaid = unfundedPremiumTotals.get(key);
    if (unpaid !== undefined && (!state.liabilities[key]?.balance.currency.equals(unpaid.currency) || state.liabilities[key]!.balance.compare(unpaid) < 0))
      d2Invalid("Outstanding health premium originals exceed the actual payable balance");
    const r = bindings.get(`liability:${key}`);
    if (r !== undefined && (!state.liabilities[key] || !state.liabilities[key]!.balance.currency.equals(r.currency))) d2Invalid("Archived liability removed or currency changed");
  }
  if (!indexedRecords.has(state.accounts) || !indexedRecords.has(state.liabilities)) for (const [key, r] of bindings.entries()) {
    if (key.startsWith("bank:") && !state.accounts[r.bankAccountId] || key.startsWith("liability:") &&
        (r.kind === "card_interest_payment" && !state.liabilities[r.liabilityId] || r.kind === "heloc_phase_service" && !state.liabilities[r.service.liabilityId]))
      d2Invalid("Archived resource removed");
  }
  const consumerClaimRoot = consumerClaimTotals.size > 0 ? checkpointIndex(state, "obligations") : undefined;
  const pensionClaimRoot = hasPensionClaims ? checkpointIndex(state, "obligations") : undefined;
  if (pensionClaimRoot !== undefined) for (const change of pensionClaimRoot.changesSince(previous?.pensionClaimRoot ?? new PersistentStringIndex<object>()).changes) {
    const r = sources.get(idempotencyKey("pension:claim", change.key));
    if (r?.kind !== "household_domain" || r.evidence.pension === undefined) continue;
    const proof = state.d2PostedTransactions?.[accountingTransactionId(r.operationId)] ?? d2Invalid("Pension right has no committed journal");
    validateD2Posting(state, proof.transaction.id, proof, source);
  }
  if (consumerClaimRoot !== undefined) {
    for (const change of consumerClaimRoot.changesSince(previous?.consumerClaimRoot ?? new PersistentStringIndex<object>()).changes)
      if (consumerClaimTotals.has(change.key)) changedConsumerClaims.add(change.key);
    for (const id of changedConsumerClaims) {
      const claim = state.obligations[id], history = consumerClaimTotals.get(id)!;
      if (!claim || !history.recognized || claim.settlementIds.length !== history.settlements ||
          !claim.outstandingAmount.equals(claim.originalAmount.minus(history.settled)))
        d2Invalid("Consumer debt outstanding claim differs from canonical recognition and actual posted settlements");
    }
  }
  orderedHelocDeltas.sort((a, b) => a.registration.helocJournalOrdinal! - b.registration.helocJournalOrdinal!);
  for (const { transaction, registration } of orderedHelocDeltas) {
    const e = registration.evidence;
    const ordinal = registration.helocJournalOrdinal!;
    const frontier = helocJournalFrontiers.get(e.liabilityId);
    if (ordinal !== (frontier?.ordinal ?? 0) + 1 || frontier !== undefined && transaction.date < frontier.date)
      d2Invalid("HELOC journal has a missing or reordered occurrence");
    const prior = e.priorTransactionId === undefined ? undefined : state.d2PostedTransactions?.[e.priorTransactionId]?.registration;
    if (prior?.kind === "consumer_debt_original" && prior.helocJournalOrdinal !== undefined && prior.helocJournalOrdinal >= ordinal)
      d2Invalid("HELOC occurrence precedes its canonical predecessor");
    helocJournalFrontiers.set(e.liabilityId, { ordinal, date: transaction.date });
  }
  // Deltas are keyed by transaction ID. Rebuild the same per-line order on
  // cold import, including predecessors in older archives without ordinals.
  let principalVisits = 0;
  const appendPrincipal = (proof: PrincipalProof): void => {
    const { transaction, registration: r } = proof;
    const predecessor = r.evidence.priorTransactionId;
    if (predecessor !== undefined && principalDeltas.has(predecessor))
      d2Invalid("HELOC principal archive is missing an earlier ordered predecessor");
    const id = r.evidence.liabilityId;
    const count = (helocPrincipalCounts.get(id) ?? 0) + 1;
    if (r.helocPrincipalOrdinal !== undefined && r.helocPrincipalOrdinal !== count)
      d2Invalid("HELOC principal archive ordinal is missing or reused");
    appendHelocPrincipalPrefix(proof, r.evidence, count, helocPrincipalPrefixes);
    helocPrincipalCounts.set(id, count);
    principalDeltas.delete(transaction.id);
    principalVisits++;
  };
  const principalGroups = new Map<string, PrincipalProof[]>();
  for (const proof of principalDeltas.values()) {
    const group = JSON.stringify([proof.registration.evidence.liabilityId, proof.transaction.date]);
    const rows = principalGroups.get(group);
    if (rows === undefined) principalGroups.set(group, [proof]);
    else rows.push(proof);
  }
  for (const key of [...principalGroups.keys()].sort()) {
    const rows = principalGroups.get(key)!;
    const before = helocPrincipalCounts.get(rows[0]!.registration.evidence.liabilityId) ?? 0;
    const slots = new Array<PrincipalProof | undefined>(rows.length);
    const legacy: PrincipalProof[] = [];
    for (const row of rows) {
      const ordinal = row.registration.helocPrincipalOrdinal;
      if (ordinal === undefined) { legacy.push(row); continue; }
      const offset = ordinal - before - 1;
      if (offset < 0 || offset >= slots.length || slots[offset] !== undefined)
        d2Invalid("HELOC principal archive has an inconsistent boundary order");
      slots[offset] = row;
    }
    // Legacy records lack the new ordinal. Reserve the known slots first so
    // a same-instant legacy record cannot move across an ordered record.
    const legacyById = new Map(legacy.map(row => [row.transaction.id, row]));
    const legacyOrder: PrincipalProof[] = [];
    const visitLegacy = (row: PrincipalProof): void => {
      if (!legacyById.delete(row.transaction.id)) return;
      const predecessor = row.registration.evidence.priorTransactionId;
      const prior = predecessor === undefined ? undefined : legacyById.get(predecessor);
      if (prior !== undefined) visitLegacy(prior);
      legacyOrder.push(row);
    };
    for (const row of legacy.sort((a, b) => a.transaction.id.localeCompare(b.transaction.id))) visitLegacy(row);
    let inherited = 0;
    for (const row of slots) appendPrincipal(row ?? legacyOrder[inherited++]!);
  }
  for (const proof of compactServices) {
    const r = proof.registration;
    if (r.kind !== "consumer_debt_original") continue;
    const { liabilityId, query, helocPrincipalPrefix: selected } = r.evidence;
    const { count, commitment } = selected!;
    const prefix = helocPrincipalPrefixes.get(helocPrincipalKey(liabilityId, count));
    const next = helocPrincipalPrefixes.get(helocPrincipalKey(liabilityId, count + 1));
    const genesis = helocPrincipalGenesis(query.binding);
    const orderedBefore = (row: HelocPrincipalPrefix): boolean => row.date < proof.transaction.date ||
      row.date === proof.transaction.date && row.journalOrdinal !== undefined && row.journalOrdinal < r.helocJournalOrdinal!;
    if ((count === 0 ? commitment !== genesis : !prefix?.valid || prefix.genesis !== genesis ||
          prefix.commitment !== commitment || !orderedBefore(prefix) || !prefix.balance.equals(r.evidence.balanceBefore)) ||
        (next !== undefined && (orderedBefore(next) || next.date === proof.transaction.date && next.journalOrdinal === undefined)) ||
        (helocPrincipalLeg(proof.transaction, r.evidence) !== undefined && r.helocPrincipalOrdinal !== count + 1))
      d2Invalid("HELOC installment differs from its archived principal prefix");
    if (!generatedD2PostingProofs.has(proof)) qualifyConsumerDebtPosting(proof.transaction, r.evidence, undefined, {
      count, balance: r.evidence.balanceBefore,
      prefix: n => helocPrincipalPrefixes.get(helocPrincipalKey(liabilityId, n)),
      posting: id => state.d2PostedTransactions?.[id],
    });
  }
  if (consumerProofVisits > 0 || fixedLoanProofVisits > 0 || changedConsumerClaims.size > 0) {
    try {
      executionStateIndexes.get(state)?.historyMeter?.({ consumerDebtProofsValidated: consumerProofVisits,
        consumerDebtClaimsValidated: changedConsumerClaims.size, consumerHelocPrincipalRowsAppended: principalVisits,
        fixedLoanPostingsValidated: fixedLoanProofVisits });
    } catch { /* Instrumentation cannot change journal admission. */ }
  }
  d2PostingHistories.set(state, { index, inventory, bindings, sources, sourceProofs, consumerBankEvents, consumerIssuerAuthorizations,
    helocPrincipalCounts, helocPrincipalPrefixes, helocJournalFrontiers, helocJournalIdentities,
    consumerClaimTotals, ...(consumerClaimRoot === undefined ? {} : { consumerClaimRoot }), ...(pensionClaimRoot === undefined ? {} : { pensionClaimRoot }), cardRefundTotals,
    s4Proofs, unfundedPremiumTotals, payrollIntervals, fixedLoanTotals, fsaPaidOriginals, fsaDeposits, identities: indexedIdentityRegistry(state.identities) });
};
const d2ReceiptWrite = (_key: string, previous: D2SettlementReceipt | undefined, next: D2SettlementReceipt | undefined): void => {
  if (previous !== undefined && (next === undefined || paymentValue(previous) !== paymentValue(next)))
    d2Invalid("Committed receipt cannot be removed or rewritten");
};
const d2ReceiptIndex = (record: Record<string, D2SettlementReceipt> | undefined): PersistentStringIndex<object> =>
  (record === undefined ? undefined : indexedRecords.get(record)?.index)?.fork()
    ?? new PersistentStringIndex<object>(Object.entries(record ?? {}).map(([key, value]) => [key, freezePayment(value)] as const));
interface D2ReceiptHistory {
  readonly index: PersistentStringIndex<object>;
  readonly consumed: PersistentStringIndex<string>;
  readonly eventOrder: PersistentStringIndex<D2SettlementReceipt>;
  readonly banks: PersistentStringIndex<{ readonly personId: string; readonly ownerId: string; readonly household: boolean; readonly currency: Currency }>;
  readonly liabilities: PersistentStringIndex<{ readonly currency: Currency; readonly issuerId: string; readonly personId: string; readonly householdId: string }>;
  readonly fsaPlans: PersistentStringIndex<PersistentStringIndex<D2FsaSettlementReceipt>>;
  readonly legacyFsaPlans: PersistentStringIndex<string>;
  readonly cardEvidence: PersistentStringIndex<{ readonly first: string; readonly second?: string }>;
  readonly identities: AuthoritativeIdentityRegistry;
}
const d2ReceiptHistories = new WeakMap<AuthoritativeState, D2ReceiptHistory>();
const fsaReceiptScope = (source: Pick<D2FsaSettlementReceipt["source"], "householdId" | "personId" | "planId" | "planYearId">): string =>
  JSON.stringify([source.householdId, source.personId, source.planId, source.planYearId]);
const cardEvidenceKeys = (source: D2CardSettlementReceipt["source"]): readonly string[] =>
  [JSON.stringify([source.issuerId, "quote", source.quoteId]), JSON.stringify([source.issuerId, "charge", source.chargeId]),
    JSON.stringify([source.issuerId, "statement", source.statementId])];

/** Structurally validated journal lookups for one plan or one issuer event. */
export const authoritativeFsaPlanReceipts = (state: AuthoritativeState, source: Parameters<typeof fsaReceiptScope>[0]): readonly D2FsaSettlementReceipt[] => {
  validateD2SettlementReceipts(state);
  const plan = d2ReceiptHistories.get(state)!.fsaPlans.get(fsaReceiptScope(source));
  return plan === undefined ? [] : [...plan.entries()].map(([, row]) => row);
};
export const hasConflictingCardReceipt = (state: AuthoritativeState, receipt: D2CardSettlementReceipt): boolean => {
  validateD2SettlementReceipts(state);
  const { cardEvidence } = d2ReceiptHistories.get(state)!;
  return cardEvidenceKeys(receipt.source).some(key => {
    const match = cardEvidence.get(key);
    return match !== undefined && (match.first !== receipt.id || match.second !== undefined);
  });
};
const admitD2EventOrder = (events: PersistentStringIndex<D2SettlementReceipt>, r: D2SettlementReceipt): void => {
  const order = r.source.executionOrder;
  if (order !== undefined && (!order.sequenceId.trim() || !Number.isSafeInteger(order.position) || order.position < 0))
    d2Invalid("Invalid source execution order");
  const keys = new Set([r.originalTransaction, r.paymentTransaction].flatMap(tx => tx.legs.flatMap(leg =>
    leg.type === "cash" ? [JSON.stringify(["bank", leg.accountId, tx.date])]
      : leg.type === "liability" ? [JSON.stringify(["liability", leg.entityId, tx.date])] : [])));
  for (const key of keys) {
    const prior = events.get(key), before = prior?.source.executionOrder;
    if (prior !== undefined && (before === undefined || order === undefined ||
        before.sequenceId !== order.sequenceId || before.position >= order.position))
      d2Invalid("Same-instant resource use requires independently source-authenticated execution order");
    events.set(key, r);
  }
};
export const assertD2SettlementReceiptHistoryPreserved = (before: AuthoritativeState, after: AuthoritativeState): void => {
  const prior = d2ReceiptHistories.get(before)?.index ?? d2ReceiptIndex(before.d2SettlementReceipts);
  for (const change of d2ReceiptIndex(after.d2SettlementReceipts).changesSince(prior).changes)
    if (change.before !== undefined && (change.after === undefined || paymentValue(change.before) !== paymentValue(change.after)))
      d2Invalid("Committed receipt history is append-only");
};
const d2ReceiptAmounts = (r: D2SettlementReceipt): readonly Money[] => [r.amount, r.bankCashBefore,
  ...r.originalTransaction.legs.map(l => l.amount), ...r.paymentTransaction.legs.map(l => l.amount),
  ...(r.kind === "fsa_paid_reimbursement" ? [r.eligibleExpense, r.entitlementConsumed]
    : r.kind === "card_interest_payment" ? [r.liabilityBefore, r.postedInterest, r.postedFee, r.interestAllocation, r.principalAllocation, r.feeAllocation, r.source.minimum]
    : [r.openingPrincipal, r.principalPaid, r.interest, r.fee])];
/** The exact canonical source evidence value is deliberately transparent. This
 * fingerprint detects binding changes, but confers no publisher authority. */
export const d2SettlementSourceFingerprint = (source: D2FsaSourceBinding | D2CardSourceBinding | D2HelocSourceBinding): string => paymentValue(source);
const d2ConsumptionKeys = (r: D2SettlementReceipt): readonly IdempotencyKey[] => {
  const pairs: readonly (readonly [string, string])[] = [
    ["receipt", r.id], ["operation", r.operationId], ["authorization", r.authorizationId], ["claim", r.claimId],
    ["payment", r.paymentId], ["source-approval", r.source.sourceApprovalId], ["payment-approval", r.source.paymentApprovalId],
    ["transaction", r.originalTransaction.id], ["transaction", r.paymentTransaction.id],
    ["recognition", r.recognitionId], ["settlement", r.settlementId],
    ...(r.kind === "fsa_paid_reimbursement" ? [
      ["medical-receipt", r.source.medicalReceiptId], ["expense-payment", r.source.expensePaymentId],
      ["entitlement-consumption", r.source.entitlementConsumptionId],
    ] as const : r.kind === "card_interest_payment" ? [["issuer-charge", JSON.stringify([r.source.issuerId, r.source.chargeId])]] as const
      : [["heloc-period", JSON.stringify([r.source.issuerId, r.source.lineId, r.source.periodStart, r.source.periodEnd])],
        ["heloc-bank-debit", r.source.bankDebitId], ["heloc-funding", r.source.fundingId], ["heloc-interest-claim", r.source.interestClaimId]] as const),
  ];
  const keys = pairs.map(([kind, value]) => idempotencyKey(`d2-shared:${kind}`, value));
  return r.kind === "heloc_phase_service" && r.originalProof === "principal_only" ? [...new Set(keys)] : keys;
};
const validateD2Receipt = (state: AuthoritativeState, key: string, r: D2SettlementReceipt): void => {
  if (!r || r.schemaVersion !== (r.kind === "heloc_phase_service" ? "d2-shared/heloc-settlement/v1"
      : r.kind === "fsa_paid_reimbursement" && r.restrictedEvent !== undefined ? "d2-shared/settlement-receipt/v3"
      : r.nativeHousehold === undefined ? "d2-shared/settlement-receipt/v1" : "d2-shared/settlement-receipt/v2") ||
      r.kind === "heloc_phase_service" && r.nativeHousehold !== undefined || key !== r.id ||
      !["fsa_paid_reimbursement", "card_interest_payment", "heloc_phase_service"].includes(r.kind) || r.kind !== r.source.kind)
    d2Invalid("Unknown or malformed receipt schema/family");
  if (r.kind === "fsa_paid_reimbursement" && ((r.restrictedContext === undefined) !== (r.restrictedEvent === undefined) ||
      (r.restrictedEvent ? !/^[a-f0-9]{64}$/.test(r.restrictedRequestDigest ?? "") : r.restrictedRequestDigest !== undefined)))
    d2Invalid("Restricted FSA reimbursement requires its original reference and context");
  const strings = [r.id, r.operationId, r.authorizationId, r.claimId, r.paymentId, r.recognitionId, r.settlementId,
    r.bankAccountId, r.source.sourceId, r.source.sourceVersion, r.source.ruleVersion, r.source.householdId, r.source.personId,
    r.source.sourceApprovalId, r.source.paymentApprovalId, ...r.traceIds,
    ...(r.kind === "fsa_paid_reimbursement" ? [r.source.planId, r.source.planYearId, r.source.memberId, r.source.payeeId,
      r.source.medicalReceiptId, r.source.expensePaymentId, r.source.entitlementConsumptionId]
      : r.kind === "card_interest_payment" ? [r.liabilityId, r.source.issuerId, r.source.statementId, r.source.chargeId, r.source.quoteId]
      : [r.liabilityId, r.source.issuerId, r.source.lineId, r.source.checkpointId, r.source.historyVersion,
        r.source.documentId, r.source.documentVersion, r.source.originalInputDigest, r.source.interestClaimId, r.source.fundingId, r.source.bankDebitId])];
  if (strings.some(s => typeof s !== "string" || !s.trim()) || r.traceIds.length === 0 ||
      new Set(r.traceIds).size !== r.traceIds.length || r.sourceEvidenceFingerprint !== d2SettlementSourceFingerprint(r.source))
    d2Invalid("Missing identity, approval, trace or exact source fingerprint");
  for (const at of [r.effectiveAt, r.source.publishedAt, r.source.knownAt, r.originalTransaction.date, r.paymentTransaction.date]) instant(at);
  if (r.originalTransaction.date > r.effectiveAt || r.paymentTransaction.date !== r.effectiveAt ||
      r.source.publishedAt > r.source.knownAt || r.source.knownAt > r.effectiveAt ||
      (r.originalTransaction.id === r.paymentTransaction.id && !(r.kind === "heloc_phase_service" && r.originalProof === "principal_only")))
    d2Invalid("Source and economic event ordering mismatch");
  const bank = state.accounts[r.bankAccountId];
  if (!bank || !["checking", "savings"].includes(bank.kind) || bank.ownerId !== (r.nativeHousehold ? r.source.householdId : r.source.personId))
    d2Invalid("Receipt requires an independently source-bound owned BANK");
  // The receipt must match each validated journal. Current publisher reads
  // belong to qualifyD2Receipt, including both native source attachments.
  if (r.nativeHousehold && (!r.nativeHousehold.original || !r.nativeHousehold.settlement))
    d2Invalid("Both actual native original and settlement attachments are required");
  for (const amount of d2ReceiptAmounts(r))
    if (!(amount instanceof Money) || amount.isNegative() || !amount.currency.equals(bank!.cash.currency) ||
        !amount.amount.fitsScale(amount.currency.minorUnitScale)) d2Invalid("Nonnegative exact same-currency money required");
  if (!r.amount.isPositive()) d2Invalid("Zero payment cannot prove paid settlement");
  assertBalanced(r.originalTransaction); assertBalanced(r.paymentTransaction);
  const cash = (posting: "debit" | "credit", amount: Money) => createAccountingLeg({ type: "cash", posting,
    accountId: r.bankAccountId, amount, cashFlowClass: "operating" });
  // Compare economic effects only here; full transaction values (including
  // IDs, dates, order and traces) are compared to independent source authority.
  const effects = (tx: AccountingTransaction) => tx.legs.map(({ traceRefs: _trace, ...leg }) => leg);
  let original: AccountingTransaction["legs"], payment: AccountingTransaction["legs"];
  if (r.kind === "fsa_paid_reimbursement") {
    instant(r.source.incurredAt);
    if (r.source.incurredAt > r.originalTransaction.date || r.amount.compare(r.eligibleExpense) > 0 || !r.entitlementConsumed.equals(r.amount))
      d2Invalid("Reimbursement must not exceed paid eligible expense and must equal entitlement consumption");
    original = [createAccountingLeg({ type: "expense", posting: "debit", amount: r.eligibleExpense }), cash("credit", r.eligibleExpense)];
    // Reimbursement offsets the original expense; it is never fresh wage income.
    payment = [cash("debit", r.amount), createAccountingLeg({ type: "expense", posting: "credit", amount: r.amount })];
  } else if (r.kind === "heloc_phase_service") {
    for (const at of [r.source.phaseStart, r.source.phaseEnd, r.source.periodStart, r.source.periodEnd, r.source.dueAt]) instant(at);
    if (r.source.version !== "heloc-phase-source/v1" || !["b1_daily_simple", "issuer_quoted"].includes(r.source.method) ||
        !/^[a-f0-9]{64}$/.test(r.source.originalInputDigest) ||
        !["amortizing", "balloon"].includes(r.source.phase) || r.source.phaseStart > r.source.periodStart ||
        r.source.periodStart >= r.source.periodEnd || r.source.periodEnd > r.source.phaseEnd ||
        r.source.dueAt !== r.effectiveAt || r.source.dueAt < r.source.periodEnd || r.liabilityId !== r.source.liabilityId ||
        !r.principalPaid.plus(r.interest).plus(r.fee).equals(r.amount) || r.principalPaid.compare(r.openingPrincipal) > 0 ||
        !state.liabilities[r.liabilityId] || !state.liabilities[r.liabilityId]!.balance.currency.equals(r.amount.currency) ||
        (r.fee.isZero() ? r.feeNature !== "none" : r.feeNature !== "documented_service_expense"))
      d2Invalid("HELOC period, principal, fee nature or source allocation mismatch");
    const charges = r.interest.plus(r.fee);
    const principalLeg = createAccountingLeg({ type: "liability", posting: "debit", entityId: r.liabilityId, amount: r.principalPaid });
    if (charges.isZero()) {
      if (r.originalProof !== "principal_only" || r.chargeLiabilityId !== null || paymentValue(r.originalTransaction) !== paymentValue(r.paymentTransaction))
        d2Invalid("Principal-only HELOC requires exactly one original actual journal");
      original = payment = [principalLeg, cash("credit", r.amount)];
    } else {
      if (r.originalProof !== "recognized_charge" || !r.chargeLiabilityId || r.chargeLiabilityId === r.liabilityId ||
          !state.liabilities[r.chargeLiabilityId] || !state.liabilities[r.chargeLiabilityId]!.balance.currency.equals(r.amount.currency))
        d2Invalid("HELOC charges require a separate existing temporary payable");
      original = [createAccountingLeg({ type: "expense", posting: "debit", amount: charges }),
        createAccountingLeg({ type: "liability", posting: "credit", entityId: r.chargeLiabilityId!, amount: charges })];
      payment = [...(r.principalPaid.isPositive() ? [principalLeg] : []),
        createAccountingLeg({ type: "liability", posting: "debit", entityId: r.chargeLiabilityId!, amount: charges }), cash("credit", r.amount)];
    }
  } else {
    const liability = state.liabilities[r.liabilityId];
    if (!liability || !liability.balance.currency.equals(r.amount.currency) ||
        !r.interestAllocation.plus(r.principalAllocation).plus(r.feeAllocation).equals(r.amount) ||
        r.interestAllocation.compare(r.postedInterest) > 0 || r.feeAllocation.compare(r.postedFee) > 0 ||
        r.principalAllocation.compare(r.liabilityBefore) > 0 || r.amount.compare(r.source.minimum) < 0)
      d2Invalid("Missing liability or inconsistent source-approved allocation/minimum");
    const charges = r.postedInterest.plus(r.postedFee);
    if (!charges.isPositive()) d2Invalid("Missing posted issuer charge");
    original = [createAccountingLeg({ type: "expense", posting: "debit", amount: charges }),
      createAccountingLeg({ type: "liability", posting: "credit", entityId: r.liabilityId, amount: charges })];
    payment = [createAccountingLeg({ type: "liability", posting: "debit", entityId: r.liabilityId, amount: r.amount }), cash("credit", r.amount)];
  }
  if (paymentValue(effects(r.originalTransaction)) !== paymentValue(original) || paymentValue(effects(r.paymentTransaction)) !== paymentValue(payment))
    d2Invalid("Original/payment signed economic effects differ from receipt");
};
/** Structural history validation never labels imported external evidence trusted.
 * Persistent snapshots compare only appended receipt/index paths during execution. */
export const validateD2SettlementReceipts = (state: AuthoritativeState): void => {
  const previous = d2ReceiptHistories.get(state), index = d2ReceiptIndex(state.d2SettlementReceipts);
  const delta = index.changesSince(previous?.index ?? new PersistentStringIndex<object>()).changes;
  const consumed = previous?.consumed.fork() ?? new PersistentStringIndex<string>();
  const eventOrder = previous?.eventOrder.fork() ?? new PersistentStringIndex<D2SettlementReceipt>();
  const banks = previous?.banks.fork() ?? new PersistentStringIndex<{ readonly personId: string; readonly ownerId: string; readonly household: boolean; readonly currency: Currency }>();
  const liabilities = previous?.liabilities.fork() ?? new PersistentStringIndex<{
    readonly currency: Currency; readonly issuerId: string; readonly personId: string; readonly householdId: string }>();
  const fsaPlans = previous?.fsaPlans.fork() ?? new PersistentStringIndex<PersistentStringIndex<D2FsaSettlementReceipt>>();
  const legacyFsaPlans = previous?.legacyFsaPlans.fork() ?? new PersistentStringIndex<string>();
  const cardEvidence = previous?.cardEvidence.fork() ?? new PersistentStringIndex<{ readonly first: string; readonly second?: string }>();
  const priorIds = previous === undefined ? undefined : identityIndexes.get(previous.identities);
  const nextIds = identityIndexes.get(state.identities);
  const full = previous !== undefined && previous.identities !== state.identities && (priorIds === undefined || nextIds === undefined);
  if ((index.size > 0 || (previous?.index.size ?? 0) > 0) && priorIds !== undefined && nextIds !== undefined)
    for (const kind of identityKinds) for (const change of nextIds[kind].changesSince(priorIds[kind]).changes)
      if (change.before !== undefined && change.after === undefined) d2Invalid("Historical identities cannot be removed");
  // Cold imports may enumerate receipts by ID. Only authenticated source order
  // may establish economic precedence, including across portable checkpoints.
  const orderedDelta = [...delta].sort((a, b) =>
    (state.d2SettlementReceipts?.[a.key]?.source.executionOrder?.position ?? 0) -
    (state.d2SettlementReceipts?.[b.key]?.source.executionOrder?.position ?? 0));
  for (const change of orderedDelta) {
    if (change.before !== undefined && (change.after === undefined || paymentValue(change.before) !== paymentValue(change.after)))
      d2Invalid("Committed receipt cannot be removed or rewritten");
    if (change.before !== undefined) continue;
    const r = state.d2SettlementReceipts?.[change.key] ?? d2Invalid("Missing receipt");
    validateD2Receipt(state, change.key, r);
    if (r.kind === "fsa_paid_reimbursement" && r.restrictedEvent) {
      const event = state.fsaRestrictedEvents?.[fsaEventKey(r.restrictedEvent)];
      if (event?.effect.kind !== "reimbursement" || event.effect.receiptId !== r.id ||
          fsaBankScopeKey(event.reference.scope) !== fsaBankScopeKey(r.source))
        fsaInvalid("Restricted receipt lacks its actual lot consumption");
    }
    const coldContext = previous === undefined || nativeCheckpointImports.has(state)
      ? r.kind === "fsa_paid_reimbursement" && r.restrictedContext ? r.restrictedContext : r.nativeHousehold?.settlement.context
      : undefined;
    if (coldContext && qualifyD2Receipt(r, coldContext).status !== "qualified")
      d2Invalid("Native receipt original source unavailable on cold import");
    if (!matchD2PostedTransaction(state, r, "original") || !matchD2PostedTransaction(state, r, "settlement"))
      d2Invalid("Committed receipt lacks actual archived canonical postings");
    if (coldContext && qualifyD2Receipt(r, coldContext).status !== "qualified")
      d2Invalid("Native receipt original source unavailable after cold posting validation");
    admitD2EventOrder(eventOrder, r);
    for (const id of d2ConsumptionKeys(r)) {
      if (consumed.has(id)) d2Invalid("Historical receipt/source/authorization/claim/transaction reused");
      consumed.set(id, r.id);
    }
    if (r.kind === "fsa_paid_reimbursement") {
      const scope = fsaReceiptScope(r.source);
      const plan = fsaPlans.get(scope)?.fork() ?? new PersistentStringIndex<D2FsaSettlementReceipt>();
      plan.set(r.id, r);
      fsaPlans.set(scope, plan);
      if (!r.restrictedEvent) legacyFsaPlans.set(scope, r.id);
    } else if (r.kind === "card_interest_payment") {
      for (const key of cardEvidenceKeys(r.source)) {
        const prior = cardEvidence.get(key);
        if (prior === undefined) cardEvidence.set(key, { first: r.id });
        else if (prior.second === undefined) cardEvidence.set(key, { first: prior.first, second: r.id });
      }
    }
    const boundBank = banks.get(r.bankAccountId);
    const ownerId = r.nativeHousehold ? r.source.householdId : r.source.personId;
    if (boundBank !== undefined && (boundBank.ownerId !== ownerId || boundBank.household !== !!r.nativeHousehold)) d2Invalid("BANK ownership binding changed");
    banks.set(r.bankAccountId, { personId: r.source.personId, ownerId, household: !!r.nativeHousehold, currency: r.amount.currency });
    if (r.kind === "card_interest_payment" || r.kind === "heloc_phase_service") {
      const prior = liabilities.get(r.liabilityId);
      if (prior !== undefined && (prior.issuerId !== r.source.issuerId || prior.personId !== r.source.personId || prior.householdId !== r.source.householdId))
        d2Invalid("Source-bound liability issuer/household/person changed");
      liabilities.set(r.liabilityId, { currency: r.amount.currency, issuerId: r.source.issuerId,
        personId: r.source.personId, householdId: r.source.householdId });
    }
  }
  const checkIds = (r: D2SettlementReceipt): void => {
    if (![r.originalTransaction.id, r.paymentTransaction.id].every(id => state.identities.postedTransactionIds.includes(id)) ||
        !state.identities.recognitionIds.includes(r.recognitionId) || !state.identities.settlementIds.includes(r.settlementId) ||
        d2ConsumptionKeys(r).some(id => !state.identities.externalIdempotencyKeys.includes(id))) d2Invalid("Missing committed receipt identities");
  };
  if (full) for (const r of Object.values(state.d2SettlementReceipts ?? {})) checkIds(r);
  else for (const change of delta) { const r = state.d2SettlementReceipts?.[change.key]; if (r !== undefined) checkIds(r); }
  const changedKeys = (record: object): Iterable<string> => indexedRecords.get(record)?.dirty ?? Object.keys(record);
  for (const key of changedKeys(state.accounts)) {
    const binding = banks.get(key), bank = state.accounts[key];
    if (binding !== undefined && (!bank || bank.ownerId !== binding.ownerId || !["checking", "savings"].includes(bank.kind) ||
        !bank.cash.currency.equals(binding.currency))) d2Invalid("Historical BANK reference changed");
  }
  for (const key of changedKeys(state.liabilities)) {
    const binding = liabilities.get(key), liability = state.liabilities[key];
    if (binding !== undefined && (!liability || !liability.balance.currency.equals(binding.currency))) d2Invalid("Historical liability reference changed");
  }
  // Cold record replacement can omit referenced resources without a dirty key.
  if (!indexedRecords.has(state.accounts)) {
    for (const [key] of banks.entries()) if (!state.accounts[key]) d2Invalid("Historical BANK removed");
  }
  if (!indexedRecords.has(state.liabilities)) {
    for (const [key] of liabilities.entries()) if (!state.liabilities[key]) d2Invalid("Historical liability removed");
  }
  // A removed optional record must not make historical consumption disappear.
  // Cold imports scan once; indexed execution checks only identity additions.
  const receiptKeyPrefix = idempotencyKey("d2-shared:receipt", "sentinel").slice(0, -"8:sentinel".length);
  const inventory = priorIds !== undefined && nextIds !== undefined
    ? nextIds.externalIdempotencyKeys.changesSince(priorIds.externalIdempotencyKeys).changes.flatMap(c => c.after === undefined ? [] : [c.after])
    : state.identities.externalIdempotencyKeys;
  for (const id of inventory) if (id.startsWith(receiptKeyPrefix) && !consumed.has(id))
    d2Invalid("Receipt inventory exists without its immutable receipt");
  d2ReceiptHistories.set(state, { index, consumed, eventOrder, banks, liabilities, fsaPlans, legacyFsaPlans, cardEvidence, identities: indexedIdentityRegistry(state.identities) });
};
const qualifyD2Receipt = (receipt: D2SettlementReceipt, context: D2SettlementSourceContext): D2SourceQualification => {
  instant(context.asOf); instant(context.dataCutoff);
  if (receipt.nativeHousehold) for (const role of ["original", "settlement"] as const)
    qualifyNativeRegistration(role === "original" ? receipt.originalTransaction : receipt.paymentTransaction,
      d2SettlementPostingRegistration(receipt, role));
  if (receipt.source.knownAt > context.dataCutoff || receipt.source.publishedAt > context.asOf)
    return { status: "incomplete", reason: "source_not_qualified" };
  const authority = d2SourceAuthorities.get(receipt.kind);
  if (authority === undefined) return { status: "incomplete", reason: "source_unavailable" };
  const result = authority.qualify(freezePayment(receipt.source), Object.freeze({ ...context }));
  if (result.status === "qualified" && !samePaymentValue(result.receipt, receipt))
    d2Invalid("Receipt differs from independently requalified source, approvals or actual signed journals");
  return result;
};
const approvedHelocRegistrations = new WeakSet<D2PostingRegistration>();
const postD2Journal = (state: AuthoritativeState, receipt: D2SettlementReceipt, role: "original" | "settlement"): void => {
  const registration = d2SettlementPostingRegistration(receipt, role);
  if (registration.nativeHousehold) approvedNativeRegistrations.add(registration);
  if (registration.kind === "heloc_phase_service") approvedHelocRegistrations.add(registration);
  const transaction = role === "original" ? receipt.originalTransaction : receipt.paymentTransaction;
  if (role === "settlement" && receipt.kind === "fsa_paid_reimbursement" && receipt.restrictedEvent) {
    // This isolated candidate must validate the deposit, receipt and restricted
    // lot consumption together before committing to the caller.
    commitCandidate(state, stageAccountingTransaction(state, transaction, registration, undefined, true));
  } else applyAccountingTransactionAtomically(state, transaction, registration);
};
/** Independently admitted original charge, archived by the same canonical writer.
 * Principal-only service must use the atomic settlement port instead. */
export const applyD2HelocOriginalAtomically = (state: AuthoritativeState, receipt: D2HelocSettlementReceipt,
  context: D2SettlementSourceContext): D2SourceQualification => {
  validateD2Receipt(state, receipt.id, receipt);
  const qualification = qualifyD2Receipt(receipt, context);
  if (qualification.status === "incomplete") return qualification;
  if (receipt.originalProof !== "recognized_charge" || receipt.chargeLiabilityId === null ||
      !state.liabilities[receipt.liabilityId]!.balance.equals(receipt.openingPrincipal) ||
      !state.liabilities[receipt.chargeLiabilityId]!.balance.isZero()) d2Invalid("HELOC original charge requires unchanged source-bound principal and empty temporary payable");
  const candidate = cloneAuthoritativeState(state);
  registerAuthoritativeIdentity(candidate.identities, "recognitionIds", receipt.recognitionId);
  postD2Journal(candidate, receipt, "original");
  const late = qualifyD2Receipt(receipt, context);
  if (late.status === "incomplete") return late;
  commitCandidate(state, candidate);
  return qualification;
};
const matchD2PostedTransaction = (state: AuthoritativeState, receipt: D2SettlementReceipt, role: D2PostingRegistration["role"]): boolean => {
  const expected = role === "original" ? receipt.originalTransaction : receipt.paymentTransaction;
  const proof = state.d2PostedTransactions?.[expected.id];
  if (proof === undefined) return false;
  const registration = d2SettlementPostingRegistration(receipt, role);
  // Earlier original postings have their own immutable commit operation ID.
  // Their exact transaction and underlying source identity still must match.
  const { operationId: _actualOperation, ...actualOriginal } = proof.registration;
  const { operationId: _expectedOperation, ...expectedOriginal } = registration;
  if (!samePaymentValue(proof.transaction, expected) ||
      !samePaymentValue(role === "original" ? actualOriginal : proof.registration, role === "original" ? expectedOriginal : registration))
    d2Invalid("Actual archived canonical posting/source binding differs from receipt");
  return true;
};
/** Opening and resumed states must independently admit S4 source history
 * before preparing any operation, even when no participant will run. */
export const admitS4OpeningSources = (state: AuthoritativeState, current: D2SettlementSourceContext): void => {
  const history = d2PostingHistories.get(state);
  if (!history && !Object.values(state.d2PostedTransactions ?? {}).some(isS4Posting)) return;
  if (history && history.s4Proofs.size === 0 &&
      d2PostingIndex(state.d2PostedTransactions).changesSince(history.index).changes.length === 0) return;
  validateD2PostedTransactions(state);
  const proofs = d2PostingHistories.get(state)!.s4Proofs;
  if (proofs.size === 0) return;
  let settlements: Map<string, D2SettlementReceipt> | undefined;
  for (const [, proof] of proofs.entries()) {
    if (proof.registration.kind === "household_domain" && proof.registration.evidence.version === "household-domain-posting/v4")
      validateUnfundedPremiumClaim(state, proof.transaction, proof.registration.evidence);
    requalifyS4Posting(proof, current);
    if (proof.registration.kind === "fsa_paid_reimbursement" && proof.registration.role === "settlement") {
      settlements ??= new Map(Object.values(state.d2SettlementReceipts ?? {}).map(row => [row.paymentTransaction.id, row]));
      const receipt = settlements.get(proof.transaction.id);
      if (!receipt || !matchD2PostedTransaction(state, receipt, "original") ||
          !matchD2PostedTransaction(state, receipt, "settlement") ||
          qualifyD2Receipt(receipt, current).status !== "qualified")
        d2Invalid("Native FSA settlement source unavailable");
    }
  }
};
/** Portable restore must call this separately from structural state validation.
 * The artifact's integrity fingerprint cannot replace source-owner admission. */
const observeD2SettlementReceiptHistory = (state: AuthoritativeState, context: D2SettlementSourceContext,
  retirementObservedSeparately: boolean, medicareObservation: ReturnType<typeof medicareMonthObservation>): void => {
  if (state.d2PostedTransactions === undefined && state.d2SettlementReceipts === undefined) return;
  const receiptRecord = state.d2SettlementReceipts;
  const receiptIndex = receiptRecord === undefined ? undefined : indexedRecords.get(receiptRecord)?.index;
  const receipts = receiptIndex === undefined ? Object.values(receiptRecord ?? {})
    : Array.from(receiptIndex.entries(), ([, row]) => row as D2SettlementReceipt);
  const nativePostingsObservedByReceipt = new Set<string>();
  for (const receipt of receipts) {
    if (!receipt.nativeHousehold) continue;
    for (const attachment of [receipt.nativeHousehold.original, receipt.nativeHousehold.settlement])
      if (attachment.context.asOf === context.asOf && attachment.context.dataCutoff === context.dataCutoff)
        nativePostingsObservedByReceipt.add(attachment.transactionId);
  }
  let settledOriginals: ReadonlySet<string> | undefined;
  for (const [, proof] of d2PostingHistories.get(state)!.sourceProofs.entries()) {
    if (retirementObservedSeparately && proof.registration.kind === "retirement_cash_distribution") continue;
    // The exact matched receipt observes these attachments at this same
    // cutoff below. Unsettled originals still require their own read.
    if (nativePostingsObservedByReceipt.has(proof.transaction.id)) continue;
    if (proof.registration.kind === "education_529_cash") {
      validateEducationCashPosting(state, proof, proof.registration);
      observeEducationCashPosting(proof.registration.education, context);
      continue;
    }
    if (proof.registration.kind === "education_529_roth") {
      validateEducationRothPosting(state, proof, proof.registration);
      observeEducationRothPosting(proof.registration.education, context);
      continue;
    }
    if (proof.registration.kind === "workplace_cash_original") {
      validateWorkplaceCashPosting(state, proof, proof.registration);
      observeWorkplaceCashPosting(proof.registration.workplace, proof.transaction, context);
      continue;
    }
    if (proof.registration.kind === "ira_conversion_original") {
      validateIraConversionPosting(state, proof, proof.registration);
      observeIraConversionPosting(proof.registration.conversion, context);
      continue;
    }
    const personOriginal = personBankOriginalKind(proof);
    if (personOriginal !== undefined) {
      settledOriginals ??= new Set(receipts.map(receipt => receipt.originalTransaction.id));
      if (!settledOriginals.has(proof.transaction.id) &&
          !personBankOriginalAuthorities.get(personOriginal)?.(proof, context))
        d2Invalid("Person BANK original unavailable at outward observation");
      continue;
    }
    if (proof.registration.kind === "fixed_loan_original") {
      const e = proof.registration.evidence;
      if (e.context.asOf !== context.asOf || e.context.dataCutoff !== context.dataCutoff)
        d2Invalid("Fixed loan replay source observation differs from the committed run");
      qualifyFixedLoanPosting(proof.transaction, e);
      continue;
    }
    if (proof.registration.kind === "consumer_debt_original") {
      const e = proof.registration.evidence;
      if (e.query.run.asOf !== context.asOf || e.query.run.dataCutoff !== context.dataCutoff)
        d2Invalid("Consumer debt replay source observation differs from the committed run");
      qualifyConsumerDebtPosting(proof.transaction, e);
      continue;
    }
    if (isS4Posting(proof)) {
      if (proof.registration.kind === "household_domain" && proof.registration.evidence.version === "household-domain-posting/v4")
        validateUnfundedPremiumClaim(state, proof.transaction, proof.registration.evidence);
      requalifyS4Posting(proof, context);
      continue;
    }
    if (proof.registration.nativeHousehold) {
      const requalifyNativeRecord = (): boolean => {
        const r = proof.registration;
        if (r.kind === "ssa_medicare_payment") return qualifySsaReceiptSources(state, state.ssaMedicarePayments?.[r.paymentKey]
          ?? d2Invalid("Native SSA posting lost its payment record"), context, medicareObservation);
        if (r.kind === "retirement_cash_distribution" && qualifyRetirement(r.distribution, context).status !== "qualified")
          d2Invalid("Native retirement original unavailable on replay");
        return false;
      };
      const sourceQualifiedSsa = requalifyNativeRecord();
      const a = proof.registration.nativeHousehold;
      qualifyNativeRegistration(proof.transaction, sourceQualifiedSsa ? proof.registration : { ...proof.registration,
        nativeHousehold: { ...a, context: { ...a.context, asOf: context.asOf, dataCutoff: context.dataCutoff } } },
      undefined, sourceQualifiedSsa);
      if (!sourceQualifiedSsa) requalifyNativeRecord();
    }
    if (proof.registration.kind === "household_domain") {
      const e = proof.registration.evidence;
      const mixed = state.medicareRouteMonths !== undefined && e.version === "household-domain-posting/v2" &&
        e.originals[0]?.original.family === "medicare";
      const observed = mixed && e.context.asOf === context.asOf && e.context.dataCutoff === context.dataCutoff
        ? e : { ...e, context: { ...e.context, asOf: context.asOf, dataCutoff: context.dataCutoff } };
      qualifyMedicareBankPosting(proof.transaction, observed, state.medicareRouteMonths === undefined ? undefined : medicareObservation);
    }
    if (proof.registration.kind === "payroll_health_deduction") requalifyPayrollHealthPosting(proof, context);
    if (proof.registration.kind === "heloc_phase_service" && state.d2SettlementReceipts?.[proof.registration.service.id] === undefined) {
      const result = qualifyD2Receipt(proof.registration.service, context);
      if (result.status === "incomplete") throw new Error(`D2_SETTLEMENT_SOURCE_INCOMPLETE: ${result.reason}`);
    }
  }
  for (const receipt of receipts) {
    const result = qualifyD2Receipt(receipt, context);
    if (result.status === "incomplete") throw new Error(`D2_SETTLEMENT_SOURCE_INCOMPLETE: ${result.reason}`);
    if (!matchD2PostedTransaction(state, receipt, "original") || !matchD2PostedTransaction(state, receipt, "settlement"))
      throw new Error("D2_SETTLEMENT_SOURCE_INCOMPLETE: posted_journal_unavailable");
  }
};
export const requalifyD2SettlementReceiptHistory = (state: AuthoritativeState, context: D2SettlementSourceContext): void => {
  const source = medicareMonthObservation(context);
  const history = medicareHistoryStructure(state);
  if (state.d2PostedTransactions !== undefined || state.d2SettlementReceipts !== undefined) {
    validateD2PostingHistory(state, history === undefined ? undefined : source);
    validateD2SettlementReceipts(state);
    observeD2SettlementReceiptHistory(state, context, false, source);
  }
  if (history !== undefined) validateSsaMedicarePayments(state, source);
  observeMedicareBoundary(state, source);
};

/** Observe independent publishers at an outward boundary. An indexed root or
 * archived receipt establishes structure, never publisher authority. */
export const observeAuthoritativeSourceHistory = (state: AuthoritativeState, context: D2SettlementSourceContext): void => {
  if (state.d2PostedTransactions === undefined && state.d2SettlementReceipts === undefined &&
      state.retirementDistributionAllocations === undefined && state.ssaMedicarePayments === undefined &&
      state.fsaRestrictedEvents === undefined &&
      medicareHistoryKeys.every(key => !(key in state))) {
    assertMedicareRouteHistoryRuntimeInactive(state);
    if (medicareBoundaryScopes.has(state)) observeMedicareBoundary(state, medicareMonthObservation(context));
    return;
  }
  observeAuthoritativeSourceHistoryWith(state, context, medicareMonthObservation(context));
};

const observedImmutableSourceRoots = new WeakSet<AuthoritativeState>();
function observeAuthoritativeSourceHistoryWith(state: AuthoritativeState, context: D2SettlementSourceContext,
  source: ReturnType<typeof medicareMonthObservation>, boundary?: MedicareBoundaryScope): void {
  // The same sealed legacy replay root crosses several progress and result
  // boundaries. Its immutable journal and claim indexes need structural
  // admission once. The publisher and permission reads below remain fresh.
  if (!observedImmutableSourceRoots.has(state)) {
    validateState(state, undefined, state.medicareRouteMonths === undefined ? undefined : source);
    if (checkpointSnapshots.has(state) && state.medicareRouteMonths === undefined) observedImmutableSourceRoots.add(state);
  }
  // The retirement journal has been matched to the actual posting above.
  // Its own observation checks the distribution source and native BANK route.
  observeD2SettlementReceiptHistory(state, context, true, source);
  observeRetirementDistributionSources(state, context, true);
  for (const proof of Object.values(state.fsaRestrictedEvents ?? {})) {
    const payroll = proof.effect.kind === "employee" ? fsaPayrollContext(state, proof.effect.postingRef)?.evidence.context : undefined;
    requalifyFsaRestrictedProof(proof, context, payroll);
  }
  observeMedicareBoundary(state, source, boundary);
}

/** Compare the exact inputs to outward source admission. Callers independently
 * validate each state's accounts, claims, proofs and identities before use. */
export const equalAuthoritativeSourceHistory = (left: AuthoritativeState, right: AuthoritativeState): boolean =>
  (["d2PostedTransactions", "d2SettlementReceipts", "retirementDistributionAllocations", "ssaMedicarePayments", "fsaRestrictedEvents", ...medicareHistoryKeys] as const)
    .every(key => checkpointIndex(left, key).changesSince(checkpointIndex(right, key)).changes
      .every(change => change.before !== undefined && change.after !== undefined &&
        samePaymentValue(change.before, change.after)));

interface D2RemainingReimbursement {
  readonly remainingReimbursement?: { readonly status: "incomplete";
    readonly reason: "entitlement_installment_port_required"; readonly unreimbursedExpense: Money };
}
const d2RemainingReimbursement = (receipt: D2SettlementReceipt): D2RemainingReimbursement =>
  receipt.kind === "fsa_paid_reimbursement" && receipt.amount.compare(receipt.eligibleExpense) < 0
    ? { remainingReimbursement: { status: "incomplete", reason: "entitlement_installment_port_required",
      unreimbursedExpense: receipt.eligibleExpense.minus(receipt.amount) } } : {};
export type D2SettlementCommitResult = ({ readonly status: "committed" | "already_committed"; readonly receipt: D2SettlementReceipt } & D2RemainingReimbursement)
  | Extract<D2SourceQualification, { readonly status: "incomplete" }>;
/** Only the canonical accounting writer changes economic state. A failed source,
 * journal, funding or late validation leaves all balances and identities intact. */
export const applyD2SettlementAtomically = (state: AuthoritativeState, input: D2SettlementReceipt,
  context: D2SettlementSourceContext): D2SettlementCommitResult => {
  validateD2PostedTransactions(state);
  const receipt = freezePayment(input);
  validateD2Receipt(state, receipt.id, receipt);
  if (receipt.kind === "fsa_paid_reimbursement" && !receipt.restrictedEvent &&
      fsaRestrictedIndexes.get(state)?.bankScopes.has(fsaBankScopeKey(receipt.source)))
    fsaInvalid("Active restricted FSA plans require canonical lot consumption");
  if (receipt.nativeHousehold) {
    const settlement = receipt.nativeHousehold.settlement.context;
    if (settlement.asOf !== context.asOf || settlement.dataCutoff !== context.dataCutoff)
      d2Invalid("Native settlement differs from the actual observation boundary");
  }
  const qualification = qualifyD2Receipt(receipt, context);
  if (qualification.status === "incomplete") return qualification;
  validateD2SettlementReceipts(state);
  const existing = state.d2SettlementReceipts?.[receipt.id];
  if (existing !== undefined) {
    if (paymentValue(existing) !== paymentValue(receipt)) d2Invalid("Repeated receipt payload changed");
    if (!matchD2PostedTransaction(state, existing, "original") || !matchD2PostedTransaction(state, existing, "settlement"))
      return { status: "incomplete", reason: "posted_journal_unavailable" };
    if (existing.kind === "fsa_paid_reimbursement" && existing.restrictedEvent) {
      const proof = state.fsaRestrictedEvents?.[fsaEventKey(existing.restrictedEvent)] ?? fsaInvalid("Missing restricted reimbursement proof");
      requalifyFsaRestrictedProof(proof, context);
    }
    return { status: "already_committed", receipt: existing, ...d2RemainingReimbursement(existing) };
  }
  const candidate = cloneAuthoritativeState(state);
  const principalOnly = receipt.kind === "heloc_phase_service" && receipt.originalProof === "principal_only";
  const priorPosted = candidate.identities.postedTransactionIds.includes(receipt.originalTransaction.id);
  if (receipt.kind === "fsa_paid_reimbursement" && receipt.restrictedEvent && !priorPosted)
    fsaInvalid("Restricted reimbursement requires a preexisting funded original");
  if (priorPosted) {
    if (!matchD2PostedTransaction(candidate, receipt, "original")) return { status: "incomplete", reason: "original_journal_unavailable" };
  }
  const bank = candidate.accounts[receipt.bankAccountId]!;
  const expectedCash = priorPosted && receipt.kind === "fsa_paid_reimbursement"
    ? receipt.bankCashBefore.minus(receipt.eligibleExpense) : receipt.bankCashBefore;
  if (!bank.cash.equals(expectedCash)) d2Invalid("Source-bound BANK opening changed or funding contended");
  if (receipt.kind === "card_interest_payment") {
    const expected = priorPosted ? receipt.liabilityBefore.plus(receipt.postedInterest).plus(receipt.postedFee) : receipt.liabilityBefore;
    if (!candidate.liabilities[receipt.liabilityId]!.balance.equals(expected)) d2Invalid("Source-bound liability opening changed");
  }
  if (receipt.kind === "heloc_phase_service") {
    if (!candidate.liabilities[receipt.liabilityId]!.balance.equals(receipt.openingPrincipal)) d2Invalid("Source-bound HELOC principal opening changed");
    if (receipt.chargeLiabilityId !== null) {
      const charges = receipt.interest.plus(receipt.fee);
      if (!candidate.liabilities[receipt.chargeLiabilityId]!.balance.equals(priorPosted ? charges : Money.zero(receipt.amount.currency)))
        d2Invalid("Source-bound HELOC temporary payable changed");
    }
    if (bank.cash.compare(receipt.amount) < 0) d2Invalid("HELOC service cannot overdraw BANK");
  }
  // This records only the approved allocation. Partial reimbursement leaves
  // remaining expense outstanding; later installments need a domain-owned
  // entitlement port. Consumption keys deliberately forbid reusing this claim.
  if (candidate.obligations[receipt.claimId]) d2Invalid("Existing claim lifecycle requires its owning domain adapter");
  if (d2ConsumptionKeys(receipt).some(id => candidate.identities.externalIdempotencyKeys.includes(id)))
    d2Invalid("Receipt operation/source/authorization/claim/transaction already consumed");
  if (!priorPosted && !principalOnly) postD2Journal(candidate, receipt, "original");
  if (candidate.identities.recognitionIds.includes(receipt.recognitionId)) {
    if (!priorPosted) d2Invalid("Recognition identity already used");
  } else registerAuthoritativeIdentity(candidate.identities, "recognitionIds", receipt.recognitionId);
  postD2Journal(candidate, receipt, "settlement");
  registerAuthoritativeIdentity(candidate.identities, "settlementIds", receipt.settlementId);
  for (const id of d2ConsumptionKeys(receipt)) registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", id);
  const record = candidate.d2SettlementReceipts ?? indexedRecord(new PersistentStringIndex<D2SettlementReceipt>(), false, d2ReceiptWrite, freezePayment).record;
  record[receipt.id] = receipt;
  candidate.d2SettlementReceipts = record;
  let restrictedProof: FsaRestrictedProof | undefined;
  if (receipt.kind === "fsa_paid_reimbursement" && receipt.restrictedEvent) {
    const event = receipt.restrictedContext ?? fsaInvalid("Restricted reimbursement requires its actual run context");
    if (event.eventAt !== receipt.effectiveAt || event.asOf !== context.asOf || event.dataCutoff !== context.dataCutoff)
      fsaInvalid("Restricted reimbursement requires a preexisting funded original and exact cutoffs");
    const qualified = qualifyFsaRestrictedEvent(receipt.restrictedEvent, event);
    if (qualified.effect.kind !== "reimbursement") fsaInvalid("Invalid restricted reimbursement event");
    restrictedProof = appendFsaRestrictedEvent(candidate, receipt.restrictedEvent, event, qualified);
  }
  validateAuthoritativeState(candidate);
  const late = qualifyD2Receipt(receipt, context);
  if (late.status === "incomplete") return late;
  if (restrictedProof) requalifyFsaRestrictedProof(restrictedProof, context);
  commitCandidate(state, candidate);
  return { status: "committed", receipt, ...d2RemainingReimbursement(receipt) };
};

const newPaymentVersion = (input: SsaMedicarePaymentInput): SsaMedicarePaymentRecord["version"] =>
  isMixedSsaSource(input.sourceInputs) ? "ssa-medicare-payment/v4" :
  input.nativeHousehold !== undefined ? "ssa-medicare-payment/v3" : (input.sourceInputs as { readonly originalSources?: unknown } | null)?.originalSources === undefined
    ? "ssa-medicare-payment/v1" : "ssa-medicare-payment/v2";
const paymentSourceBinding = (input: SsaMedicarePaymentInput): string => paymentValue({ payable: input.payable, right: input.right,
  requests: input.requests, bankAccountId: input.bankAccountId, bankCashBefore: input.bankCashBefore,
  rightSettlementId: input.rightSettlementId, sourceInputs: input.sourceInputs,
  ...(input.nativeHousehold === undefined ? {} : { nativeHousehold: input.nativeHousehold }) });
const ssaMedicarePartMonthKey = (household: string, beneficiary: string, part: string, monthStart: string): IdempotencyKey =>
  idempotencyKey("ssa-medicare:part-month", JSON.stringify([household, beneficiary, part, monthStart]));
const paymentEventConsumptionKeys = (input: Pick<SsaMedicarePaymentInput, "payable" | "requests">): readonly IdempotencyKey[] => [
  idempotencyKey("ssa-medicare:payment", input.payable.paymentId),
  ...input.requests.flatMap(r => [
    idempotencyKey("ssa-medicare:receipt", r.terms.receiptId),
    idempotencyKey("ssa-medicare:authorization", r.terms.authorizationId),
    idempotencyKey("ssa-medicare:premium", r.terms.premium.evidenceId),
    ssaMedicarePartMonthKey(r.terms.premium.householdId, r.terms.premium.beneficiaryId, r.terms.premium.part, r.terms.premium.periodStart),
  ]),
];
const paymentConsumptionKeys = (input: SsaMedicarePaymentInput, version: SsaMedicarePaymentRecord["version"]): readonly IdempotencyKey[] => {
  const [payment, ...deductions] = paymentEventConsumptionKeys(input);
  // v1 retains its exact tuple and normalization. A v2 digest witnesses
  // identity only; validatePaymentSources independently authenticates sources.
  const binding = version === "ssa-medicare-payment/v1"
    ? idempotencyKey("ssa-medicare:source-binding", paymentSourceBinding(input))
    : idempotencyKey("ssa-medicare:source-binding/v2", `sha256:${sha256(paymentSourceBinding(input))}`);
  return [payment!, binding, ...deductions];
};
const paymentClaims = (input: Pick<SsaMedicarePaymentInput, "right" | "requests">): readonly ObligationOrRight[] =>
  [input.right, ...input.requests.map(r => r.claim)];
const paymentRecognitions = (input: SsaMedicarePaymentInput): readonly RecognitionFact[] => paymentClaims(input).map(c =>
  createRecognitionFactWithHistory({ id: c.originatingRecognitionId, category: c.kind === "right" ? "ssa_gross_income" : "medicare_expense",
    amount: c.originalAmount, recognizedAt: input.payable.paymentAt }));

const validateSsaMedicarePayments = (state: AuthoritativeState,
  source?: ReturnType<typeof medicareMonthObservation>): ExecutionStateIndex["validatedSsa"] => {
  const execution = executionStateIndexes.get(state);
  const cached = execution?.validatedSsa;
  const prior = checkpointSnapshots.has(state) && cached?.nativeOriginalsOnly !== true ? undefined : cached;
  const payments = checkpointIndex(state, "ssaMedicarePayments"), accounts = checkpointIndex(state, "accounts"), claims = checkpointIndex(state, "obligations");
  const priorIds = prior === undefined ? undefined : identityIndexes.get(prior.identities), ids = identityIndexes.get(state.identities);
  const tracked = ids !== undefined &&
    [state.accounts, state.obligations].every(record => indexedRecords.has(record)) &&
    (state.ssaMedicarePayments === undefined || indexedRecords.has(state.ssaMedicarePayments)) &&
    identityKinds.every(kind => {
      const exposed = identityArrays.get(state.identities[kind]);
      return exposed !== undefined && exposed.changesSince(ids[kind]).changes.length === 0;
    });
  if (prior !== undefined && tracked && ids !== undefined && priorIds !== undefined && payments.sharesRoot(prior.payments) &&
      accounts.sharesRoot(prior.accounts) && claims.sharesRoot(prior.claims) &&
      identityKinds.every(kind => ids[kind].sharesRoot(priorIds[kind]))) return prior;
  const delta = payments.changesSince(prior?.payments ?? new PersistentStringIndex<object>()).changes;
  // Exact immutable inherited values, not a digest or source credential. A
  // replacement/removal must never make a previously committed receipt vanish.
  if (prior !== undefined && delta.some(c => c.before !== undefined))
    paymentInvalid("Committed SSA/Medicare payment history replaced or removed");
  const appendOnly = prior !== undefined && tracked && priorIds !== undefined &&
    accounts.changesSince(prior.accounts).changes.every(c => {
      const a = c.before as AccountState | undefined, b = c.after as AccountState | undefined;
      return a === undefined || b !== undefined && a.kind === b.kind && a.ownerId === b.ownerId && a.cash.currency.equals(b.cash.currency);
    }) && claims.changesSince(prior.claims).changes.every(c => !prior.claimIds.has(c.key)) &&
    identityKinds.every(kind => ids![kind].changesSince(priorIds[kind]).changes.every(c => c.after !== undefined));
  const consumed = appendOnly ? prior!.consumed.fork() : new PersistentStringIndex<string>();
  const transactions = appendOnly ? prior!.transactions.fork() : new PersistentStringIndex<string>();
  const claimIds = appendOnly ? prior!.claimIds.fork() : new PersistentStringIndex<string>();
  const settlementIds = appendOnly ? prior!.settlementIds.fork() : new PersistentStringIndex<string>();
  const entries = appendOnly ? delta.map(c => [c.key, c.after as SsaMedicarePaymentRecord] as const)
    : Object.entries(state.ssaMedicarePayments ?? {});
  let immutable = true;
  let nativeOriginalsOnly = !appendOnly || prior!.nativeOriginalsOnly;
  for (const [key, record] of entries) {
    immutable = immutable && frozenPaymentValues.has(record);
    if (!record || !["ssa-medicare-payment/v1", "ssa-medicare-payment/v2", "ssa-medicare-payment/v3", "ssa-medicare-payment/v4"].includes(record.version)
      || (record.nativeHousehold !== undefined || record.version !== "ssa-medicare-payment/v1") && newPaymentVersion(record) !== record.version
      || key !== record.id || key !== paymentKey(record.payable)
      || record.sourceInputs === undefined || !(record.bankCashBefore instanceof Money)
      || record.bankCashBefore.currency.code !== "USD" || !record.bankCashBefore.amount.fitsScale(2) || record.bankCashBefore.isNegative())
      paymentInvalid("Malformed versioned payment receipt");
    const sourceQualifiedSsa = qualifySsaReceiptSources(state, record, undefined, source);
    // The v4 source check matched the entire independently constructed
    // receipt, including its recognition, exact net and signed journal.
    // The legacy receipt paths still reconstruct their own batch and journal.
    const exactMixedReceipt = record.version === "ssa-medicare-payment/v4" && sourceQualifiedSsa;
    const batch = exactMixedReceipt ? undefined : paymentBatch(record);
    const bank = state.accounts[record.bankAccountId];
    const expected = batch === undefined ? record.transaction : ssaMedicareJournal(record, batch.conditionalNetPayable, batch.deductionAmount);
    nativeOriginalsOnly = nativeOriginalsOnly && sourceQualifiedSsa;
    const bankOwner = record.nativeHousehold
      ? (sourceQualifiedSsa ? record.nativeHousehold.route?.personOwnerId : undefined) ?? record.payable.householdId
      : record.payable.recipientId;
    if (!bank || !["checking", "savings"].includes(bank.kind) || bank.ownerId !== bankOwner
      || bank.cash.currency.code !== "USD" || batch !== undefined && (!record.netBank.equals(batch.conditionalNetPayable)
        || paymentValue(record.transaction) !== paymentValue(expected)
        || paymentValue(record.recognitions) !== paymentValue(paymentRecognitions(record)))
      || !state.identities.postedTransactionIds.includes(expected.id) || transactions.has(expected.id))
      paymentInvalid("Receipt must match owned BANK and the actually posted gross/expense/net journal");
    if (record.nativeHousehold) {
      const proof = state.d2PostedTransactions?.[expected.id];
      if (!proof || proof.registration.kind !== "ssa_medicare_payment" || proof.registration.paymentKey !== key ||
          !samePaymentValue(proof.transaction, expected) || !samePaymentValue(proof.registration.nativeHousehold, record.nativeHousehold) ||
          bank!.id !== record.bankAccountId || bank!.kind !== record.nativeHousehold.route?.accountKind ||
          (!sourceQualifiedSsa &&
            (record.sourceInputs as { readonly originalSources?: unknown } | null)?.originalSources === undefined))
        paymentInvalid("Native SSA requires its one canonical proof and original-source v2 semantics");
      // The native proof validator independently requalifies both owners.
      // Keep the historical receipt's extra check on its original path.
      if (!sourceQualifiedSsa)
        qualifyNativePosting(expected, record.nativeHousehold, "ssa", record.payable.householdId, record.payable.recipientId, record.bankAccountId, "credit");
      if ((record.requests.length > 0 || sourceQualifiedSsa) &&
          !record.nativeHousehold.originals.some(w => w.original.family === "medicare"))
        paymentInvalid("Native SSA deductions require an independent Medicare original");
    }
    transactions.set(expected.id, key);
    const claims = paymentClaims(record), ids = [record.rightSettlementId, ...record.requests.map(r => r.draft.id)];
    for (const [index, original] of claims.entries()) {
      const sid = ids[index]!, claim = state.obligations[original.id];
      if (!sid || settlementIds.has(sid) || claimIds.has(original.id)
        || original.recognizedAt !== record.payable.paymentAt || original.settlementIds.length !== 0
        || !original.outstandingAmount.equals(original.originalAmount)
        || !claim || paymentValue(claim) !== paymentValue({ ...original, outstandingAmount: Money.zero(original.originalAmount.currency), settlementIds: [sid] })
        || !state.identities.recognitionIds.includes(original.originatingRecognitionId) || !state.identities.settlementIds.includes(sid))
        paymentInvalid("Independent same-event claims and complete separate settlement histories required");
      // Nullable indexed claims are invalid; keep the invariant's argument total.
      assertClaimInvariant(claim ?? paymentInvalid("Missing committed claim after settlement-history validation"));
      if (index > 0 && !["part_b", "part_d"].includes(record.requests[index - 1]!.terms.premium.part))
        paymentInvalid("Only positive Part B/D same-event obligations are supported");
      settlementIds.set(sid, key); claimIds.set(original.id, key);
    }
    const consumption = (exactMixedReceipt ? source?.ssaConsumption(record) : undefined) ?? paymentConsumptionKeys(record, record.version);
    for (const id of consumption) {
      if (consumed.has(id) || !state.identities.externalIdempotencyKeys.includes(id)) paymentInvalid("Incomplete or duplicate source consumption inventory");
      consumed.set(id, key);
    }
  }
  // Reuse only exact validated ancestry. A native checkpoint can carry its
  // immutable structural index, while outward admission reads its publishers.
  return execution !== undefined && (!checkpointSnapshots.has(state) || nativeOriginalsOnly) && tracked && immutable
    ? { payments, accounts, claims, identities: indexedIdentityRegistry(state.identities), consumed, transactions, claimIds, settlementIds, nativeOriginalsOnly }
    : undefined;
};

/** Narrowly privileged same-event SSA/Medicare candidate transition. The domain
 * participant must first requalify immutable A1/C2 inputs. This API accepts no
 * purported committed receipt or generic non-bank settlement authority. Every
 * receipt here is generated only after actual canonical journal application.
 */
export const applySsaMedicarePaymentAtomically = (state: AuthoritativeState, input: SsaMedicarePaymentInput,
  run?: Pick<HouseholdBankEventContext, "runId" | "asOf" | "dataCutoff">): SsaMedicarePaymentRecord => {
  assertMedicareWriterAdmission(state);
  input = freezePayment(input);
  if (isMixedSsaSource(input.sourceInputs)) paymentInvalid("Mixed SSA requires the isolated Medicare archive writer");
  const sourceQualifiedSsa = isNativeSsaMedicareOriginalInput(input.sourceInputs);
  if (sourceQualifiedSsa) {
    const context = input.nativeHousehold?.context;
    if (!context || !run || context.runId !== run.runId || context.asOf !== run.asOf || context.dataCutoff !== run.dataCutoff)
      paymentInvalid("Native SSA must be committed within its actual run and observation boundary");
  }
  validatePaymentSources(input);
  const transaction = ssaMedicarePaymentJournal(input);
  if (input.nativeHousehold && !sourceQualifiedSsa) qualifyNativePosting(transaction, input.nativeHousehold, "ssa", input.payable.householdId,
    input.payable.recipientId, input.bankAccountId, "credit");
  const { candidate, record } = stageSsaMedicarePayment(state, input, transaction);
  if (input.nativeHousehold) {
    validatePaymentSources(input);
    qualifyNativePosting(transaction, input.nativeHousehold, "ssa", input.payable.householdId, input.payable.recipientId,
      input.bankAccountId, "credit", false, undefined, undefined, sourceQualifiedSsa);
  }
  commitCandidate(state, candidate);
  return record;
};

interface MixedSsaStage {
  readonly descriptor: MedicareRouteMonthDescriptor;
  readonly expected: ExpectedMedicareSsa;
  readonly input: SsaMedicarePaymentInput;
  readonly source: ReturnType<typeof medicareMonthObservation>;
}

interface MixedBankStage {
  readonly descriptor: MedicareRouteMonthDescriptor;
  readonly expected: ExpectedMedicareBank;
  readonly source: ReturnType<typeof medicareMonthObservation>;
}

interface MixedMedicareDueEvent extends D2SettlementSourceContext {
  readonly runId: string;
  readonly scenarioId: string;
  readonly eventAt: Instant;
}

function mixedWriterOpening(opening: AuthoritativeState): AuthoritativeState {
  const indexes = identityIndexes.get(opening.identities);
  if (medicareCandidateRoots.has(opening) && executionStateIndexes.has(opening) && exactMedicareAdmission(opening) !== undefined &&
      indexes !== undefined && identityKinds.every(kind => identityArrays.get(opening.identities[kind])?.sharesRoot(indexes[kind]))) {
    // The scheduler retains this opening; every writer below mutates a
    // separate fork. Validate the opening without building an intermediate
    // immutable checkpoint. The actual closing candidate still seals one.
    if (!checkpointSnapshots.has(opening)) validateAuthoritativeState(opening);
    return opening;
  }
  return snapshotAuthoritativeCheckpoint(opening);
}

/** Append an independently selected inventory or zero row without posting economics. */
export function stageMixedMedicareNonmonetaryDue(opening: AuthoritativeState, descriptor: MedicareRouteMonthDescriptor,
  event: MixedMedicareDueEvent & { readonly key: string }): AuthoritativeState {
  validateRawMedicareValue(event);
  validateMedicareFields(event, "runId scenarioId asOf dataCutoff eventAt key");
  validateRawMedicareValue(descriptor);
  validateMedicareMonthEnvelope(descriptor);
  descriptor = freezePayment(descriptor);
  const { asOf, dataCutoff } = descriptor.reference.query;
  requireMedicareHistory(event.runId === descriptor.runId && event.scenarioId === descriptor.scenarioId &&
    event.asOf === asOf && event.dataCutoff === dataCutoff, "Mixed Medicare coverage requires the exact run, scenario and observation");
  const source = medicareMonthObservation({ asOf, dataCutoff });
  const expectedByKey = source.qualify(descriptor);
  const expected = expectedByKey.get(event.key);
  requireMedicareHistory(expected && "record" in expected && expected.record.eventAt === event.eventAt,
    "Mixed Medicare coverage requires the exact independently selected inventory or zero event");

  const before = mixedWriterOpening(opening);
  const history = medicareStructures.get(before);
  const priorDescriptor = history?.months.get(descriptor.monthKey);
  requireMedicareHistory(priorDescriptor === undefined || samePaymentValue(priorDescriptor, descriptor),
    "Mixed Medicare coverage conflicts with a retained month");
  requireMedicareHistory(!history?.rows.has(expected.key), "Mixed Medicare event already has due coverage");
  checkMedicareMonthActuals(before, descriptor, history?.bankPartClaims ?? medicareBankParts(before),
    history?.byMonth.get(descriptor.monthKey), source);

  const candidate = forkIndexedExecutionState(before, undefined, false);
  appendMixedMedicareCoverage(candidate, descriptor, expected.key, expected.record);
  validateState(candidate, undefined, source);
  return finishMixedMedicareStage(before, candidate, descriptor, source);
}

/** Execute one positive BANK Part and return an immutable archive checkpoint. */
export function stageMixedBankMedicarePayment(opening: AuthoritativeState, descriptor: MedicareRouteMonthDescriptor,
  event: MixedMedicareDueEvent & { readonly eventId: string; readonly claimId: string }): AuthoritativeState {
  return executeMixedBankMedicarePayment(opening, descriptor, event).state;
}

/** Run the same BANK writer and retain its actual result for the household scheduler. */
export function executeMixedBankMedicarePayment(opening: AuthoritativeState, descriptor: MedicareRouteMonthDescriptor,
  event: MixedMedicareDueEvent & { readonly eventId: string; readonly claimId: string }) {
  validateRawMedicareValue(event);
  validateMedicareFields(event, "runId scenarioId asOf dataCutoff eventId eventAt claimId");
  validateRawMedicareValue(descriptor);
  validateMedicareMonthEnvelope(descriptor);
  descriptor = freezePayment(descriptor);
  const { householdId, asOf, dataCutoff } = descriptor.reference.query;
  requireMedicareHistory(event.runId === descriptor.runId && event.scenarioId === descriptor.scenarioId &&
    event.asOf === asOf && event.dataCutoff === dataCutoff, "Mixed BANK execution requires the exact run, scenario and observation");
  const source = medicareMonthObservation({ asOf, dataCutoff });
  const expectedByKey = source.qualify(descriptor);
  const expected = expectedByKey.get(event.claimId);
  requireMedicareHistory(expected && !("record" in expected) && expected.kind === "bank" &&
    expected.context.eventId === event.eventId && expected.eventAt === event.eventAt,
  "Mixed BANK execution requires the exact independently selected positive Part");

  const before = mixedWriterOpening(opening);
  const history = medicareStructures.get(before);
  const priorDescriptor = history?.months.get(descriptor.monthKey);
  requireMedicareHistory(priorDescriptor === undefined || samePaymentValue(priorDescriptor, descriptor),
    "Mixed BANK execution conflicts with a retained month");
  requireMedicareHistory(!history?.rows.has(expected.key), "Mixed BANK Part already has due coverage");
  checkMedicareMonthActuals(before, descriptor, history?.bankPartClaims ?? medicareBankParts(before),
    history?.byMonth.get(descriptor.monthKey), source);

  const { context, expense, route, payableId, amount, recurrenceId, fundingPolicy } = expected;
  const bank = before.accounts[context.bankAccountId], payable = before.liabilities[payableId];
  requireMedicareHistory(context.householdId === householdId && context.direction === "debit" &&
    route.personOwnerId === undefined && (route.accountKind === "checking" || route.accountKind === "savings") &&
    bank?.id === context.bankAccountId && bank.ownerId === householdId && bank.kind === route.accountKind &&
    bank.cash.currency.equals(USD) && bank.cash.amount.fitsScale(2) &&
    payable?.id === payableId && payable.balance.currency.equals(USD) && payable.balance.amount.fitsScale(2) &&
    amount.currency.equals(USD) && amount.isPositive() && amount.amount.fitsScale(2) &&
    fundingPolicy.orderedSources.length === 1 && fundingPolicy.orderedSources[0]?.kind === "cash_account" &&
    fundingPolicy.orderedSources[0].accountId === bank.id && !fundingPolicy.allowPartial &&
    fundingPolicy.insufficientFundsBehavior === "unfunded", "Mixed BANK requires the qualified owned BANK, payable and full-debit policy");
  validateRawMedicareValue(bank.cash);
  validateRawMedicareValue(payable.balance);
  const expenseId = domainId("expense", expense.expenseId), at = expected.eventAt;
  const occurrenceId = generatedOccurrenceKey({ scenarioId: descriptor.scenarioId, primitiveInstanceId: recurrenceId,
    scheduledAt: at, semanticEffectType: "expense-recognition", economicTargetId: expenseId });
  const traceRefs = expense.recognition.traceRefs;
  requireMedicareHistory(occurrenceId === expense.occurrenceId && traceRefs,
    "Mixed BANK occurrence or lineage differs from the independent original");
  const evidence = source.bankEvidence(expected);
  const staged = transitionRecurringExpense(forkIndexedExecutionState(before), {
    expenseId, payerId: context.personId, bankAccountId: bank.id, payableId, occurrenceId, at, period: expense.period,
    amount, traceRefs, fundingPolicy, provenance: createFactProvenance({ factKind: "model_generated", sourceType: "model",
      sourceId: recurrenceId, effectiveAt: at, generatedOccurrenceKey: occurrenceId }) as ModelGeneratedFactProvenance,
  }, actual => {
    requireMedicareHistory(samePaymentValue(actual.recognition, expense.recognition) &&
      samePaymentValue(actual.settlement, expense.settlement) &&
      householdPaidExpenseBinding(actual) === evidence.paidExpenseBinding,
      "Mixed BANK writer differs from the independently qualified expense");
    source.qualifyBank("expected", actual.settlement, evidence);
    return evidence;
  }, { descriptor, expected, source });
  const candidate = staged.state;
  const common = { version: medicareDueNamespace, monthKey: descriptor.monthKey, eventAt: at, claimId: claimId(expected.key),
    expenseId, occurrenceId, physicalClaimId: staged.proposal.claimId } as const;
  const row: MedicareRouteDueRecord = staged.settlementTransaction === undefined
    ? { ...common, kind: "bank_unfunded", recognition: staged.recognitionTransaction }
    : { ...common, kind: "bank_paid", recognitionTransactionId: staged.recognitionTransaction.id,
      settlementTransactionId: staged.settlementTransaction.id };
  appendMixedMedicareCoverage(candidate, descriptor, expected.key, row);
  validateState(candidate, undefined, source);
  const state = finishMixedMedicareStage(before, candidate, descriptor, source);
  const { state: _candidate, ...posted } = staged;
  return Object.freeze({ ...posted, state });
}

/** Post one independently selected SSA event, returning only an immutable archive checkpoint. */
export function stageMixedSsaMedicarePayment(opening: AuthoritativeState, descriptor: MedicareRouteMonthDescriptor,
  event: MixedMedicareDueEvent & { readonly eventId: string; readonly paymentClaimId: string }): AuthoritativeState {
  return executeMixedSsaMedicarePayment(opening, descriptor, event).state;
}

/** Run the same SSA writer and retain its actual payment receipt. */
export function executeMixedSsaMedicarePayment(opening: AuthoritativeState, descriptor: MedicareRouteMonthDescriptor,
  event: MixedMedicareDueEvent & { readonly eventId: string; readonly paymentClaimId: string }) {
  validateRawMedicareValue(event);
  validateMedicareFields(event, "runId scenarioId asOf dataCutoff eventId eventAt paymentClaimId");
  validateRawMedicareValue(descriptor);
  validateMedicareMonthEnvelope(descriptor);
  descriptor = freezePayment(descriptor);
  const { asOf, dataCutoff } = descriptor.reference.query;
  requireMedicareHistory(event.runId === descriptor.runId && event.scenarioId === descriptor.scenarioId &&
    event.asOf === asOf && event.dataCutoff === dataCutoff, "Mixed SSA execution requires the exact run, scenario and observation");
  const source = medicareMonthObservation({ asOf, dataCutoff });
  const expectedByKey = source.qualify(descriptor);
  const expected = expectedByKey.get(event.paymentClaimId);
  requireMedicareHistory(expected && !("record" in expected) && expected.kind === "ssa" &&
    expected.payment.nativeHousehold.context.eventId === event.eventId && expected.eventAt === event.eventAt,
  "Mixed SSA execution requires the exact independently selected payment event");

  const before = mixedWriterOpening(opening);
  const history = medicareStructures.get(before);
  const priorDescriptor = history?.months.get(descriptor.monthKey);
  requireMedicareHistory(priorDescriptor === undefined || samePaymentValue(priorDescriptor, descriptor),
    "Mixed SSA execution conflicts with a retained month");
  requireMedicareHistory(!history?.rows.has(expected.key), "Mixed SSA payment already has due coverage");
  checkMedicareMonthActuals(before, descriptor, history?.bankPartClaims ?? medicareBankParts(before),
    history?.byMonth.get(descriptor.monthKey), source);

  const bank = before.accounts[expected.payment.bankAccountId];
  const { route, context } = expected.payment.nativeHousehold;
  requireMedicareHistory(bank && route && bank.id === expected.payment.bankAccountId && bank.kind === route.accountKind &&
    bank.ownerId === (route.personOwnerId ?? context.householdId), "Mixed SSA requires the independently qualified owned BANK");
  validateRawMedicareValue(bank.cash);
  const input = freezePayment({ ...expected.payment, bankCashBefore: bank.cash, sourceInputs: mixedSsaSourceRef(descriptor, expected) });
  const { candidate, record } = stageSsaMedicarePayment(before, input, ssaMedicarePaymentJournal(input), { descriptor, expected, input, source });
  return Object.freeze({ state: finishMixedMedicareStage(before, candidate, descriptor, source), record });
}

function finishMixedMedicareStage(before: AuthoritativeState, candidate: AuthoritativeState,
  descriptor: MedicareRouteMonthDescriptor, source: ReturnType<typeof medicareMonthObservation>): AuthoritativeState {
  const history = medicareStructures.get(before);
  const structure = medicareStructures.get(candidate)!;
  const dependencies = exactMedicareAdmission(before)?.dependencies.fork() ?? new PersistentStringIndex<PersistentStringIndex<string>>();
  const affected = history === undefined ? new Set<string>() : medicareAffectedMonths(history, structure, dependencies);
  affected.add(descriptor.monthKey);
  checkMedicareRouteMonths(candidate, structure, affected, source, dependencies);
  const execution = executionStateIndexes.get(candidate)!;
  execution.pendingClaimIds.clear();
  execution.pendingSettlementIds.clear();
  lockMedicareHistoryMaps(candidate);
  return snapshotCheckpoint(candidate, before, undefined, undefined, { dependencies, source });
}

function stageSsaMedicarePayment(state: AuthoritativeState, input: SsaMedicarePaymentInput,
  transaction: AccountingTransaction, mixed?: MixedSsaStage): { candidate: AuthoritativeState; record: SsaMedicarePaymentRecord } {
  const candidate = mixed === undefined ? cloneAuthoritativeState(state) : forkIndexedExecutionState(state);
  const key = paymentKey(input.payable);
  if (candidate.ssaMedicarePayments?.[key]) paymentInvalid("Payment already committed; duplicate execution rejected");
  const claims = paymentClaims(input), ids = [input.rightSettlementId, ...input.requests.map(r => r.draft.id)];
  const bank = candidate.accounts[input.bankAccountId];
  if (!bank || !bank.cash.equals(input.bankCashBefore)) paymentInvalid("BANK balance does not match source-bound event opening");
  const withholding = input.payable.taxWithholding;
  if (withholding.status === "verified_positive") {
    if (!input.nativeHousehold || (!isNativeSsaMedicareOriginalInput(input.sourceInputs) && !isMixedSsaSource(input.sourceInputs)))
      paymentInvalid("Positive SSA withholding requires independent native originals");
    ensureBenefitWithholdingPosition(candidate, input.bankAccountId, withholding.jurisdiction, withholding.taxYear);
  }
  for (const [index, original] of claims.entries()) {
    if (candidate.obligations[original.id] || candidate.identities.recognitionIds.includes(original.originatingRecognitionId))
      paymentInvalid("Previously recognized or partially settled claims are unsupported");
    const sid = ids[index]!;
    registerAuthoritativeIdentity(candidate.identities, "recognitionIds", original.originatingRecognitionId);
    registerAuthoritativeIdentity(candidate.identities, "settlementIds", sid);
    const claim = materializeClaimLifecycle({ ...original, outstandingAmount: Money.zero(original.originalAmount.currency), settlementIds: [sid] });
    assertClaimInvariant(claim);
    candidate.obligations[claim.id] = claim;
  }
  const version = newPaymentVersion(input);
  for (const id of paymentConsumptionKeys(input, version)) registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", id);
  const record = freezePayment({ ...input, version, id: key,
    netBank: input.payable.grossPayable.minus(input.requests.reduce((sum, r) => sum.plus(r.terms.amount), Money.zero(input.payable.grossPayable.currency))).minus(withholding.amount),
    transaction, recognitions: paymentRecognitions(input) });
  if (input.nativeHousehold) {
    const a = input.nativeHousehold;
    const r: D2PostingRegistration = { kind: "ssa_medicare_payment", role: "original", operationId: a.context.eventId,
      householdId: domainId("household", input.payable.householdId), personId: domainId("person", input.payable.recipientId), bankAccountId: input.bankAccountId,
      paymentKey: key, nativeHousehold: a };
    approvedNativeRegistrations.add(r);
    stagedNativeSsaPayments.set(r, record);
    const posted = stageAccountingTransaction(candidate, transaction, r, mixed);
    if (!executionStateIndexes.has(posted)) {
      reconcileClaimIdentityHistory(posted);
      validateAuthoritativeState(posted);
    }
    return { candidate: posted, record };
  }
  applyAccountingTransactionAtomically(candidate, transaction);
  const receipts = candidate.ssaMedicarePayments ?? indexedRecord(new PersistentStringIndex<SsaMedicarePaymentRecord>(), false, undefined, freezePayment).record;
  receipts[key] = record;
  candidate.ssaMedicarePayments = receipts;
  // Indexed insertion already registered each recognition/settlement above.
  // Rebuilding the registry here discards its persistent append-only proof.
  if (!executionStateIndexes.has(candidate)) reconcileClaimIdentityHistory(candidate);
  validateAuthoritativeState(candidate);
  return { candidate, record };
}

export interface PositionValuationInput {
  readonly positionId: PositionId;
  readonly price: Money;
  readonly generatedOccurrenceKey: GeneratedOccurrenceKey;
}

/** Returns one isolated valuation candidate; callers need no preceding state clone. */
export const positionValuationCandidate = (
  state: AuthoritativeState,
  input: PositionValuationInput,
): AuthoritativeState => {
  assertMedicareWriterAdmission(state);
  const candidate = cloneAuthoritativeState(state);
  const position = candidate.positions[input.positionId];
  if (position === undefined) {
    failValidation({ severity: "error", code: issueCodes.stateTargetNotFound, message: `Unknown position ${input.positionId} in valuation`, entityType: "position", entityId: input.positionId });
  }
  if (position.fixedIncome !== undefined) throw new Error("FIXED_INCOME_ISSUER_VALUATION_REQUIRED");
  if (input.price.isNegative()) {
    failValidation({ severity: "error", code: issueCodes.negativePositionInvariant, message: `Valuation creates a negative price in ${input.positionId}`, entityType: "position", entityId: input.positionId, fieldPath: "price" });
  }
  if (!input.price.currency.equals(position.price.currency)) {
    failValidation({ severity: "error", code: issueCodes.runBaseCurrencyMismatch, message: `Valuation currency ${input.price.currency.code} does not match position ${input.positionId}`, entityType: "position", entityId: input.positionId, fieldPath: "price" });
  }
  registerAuthoritativeIdentity(candidate.identities, "generatedOccurrenceKeys", input.generatedOccurrenceKey);
  candidate.positions[input.positionId] = { ...position, price: input.price };
  validateAuthoritativeState(candidate);
  return candidate;
};

/** Commits a non-cash valuation and its generated occurrence identity atomically. */
export const applyPositionValuationAtomically = (state: AuthoritativeState, input: PositionValuationInput): void => {
  commitCandidate(state, positionValuationCandidate(state, input));
};

interface FixedIncomePostingAuthority {
  qualify(selection: FixedIncomeSelection, run: FixedIncomeRunScope): FixedIncomeQualification;
  assertPosition(event: QualifiedFixedIncomeEvent, state: AuthoritativeState): void;
}
let fixedIncomePostingAuthority: FixedIncomePostingAuthority | undefined;

/** Installed by the original publisher adapter. Replay addresses cannot install authority. */
export function registerFixedIncomePostingAuthority(authority: FixedIncomePostingAuthority): void {
  if (fixedIncomePostingAuthority !== undefined) throw new Error("FIXED_INCOME_AUTHORITY_DUPLICATE");
  fixedIncomePostingAuthority = Object.freeze({ ...authority });
}

export type FixedIncomePostingResult = Extract<FixedIncomeQualification, { status: "incomplete" }> |
  { readonly status: "committed"; readonly event: QualifiedFixedIncomeEvent; readonly transactions: readonly AccountingTransaction[] };

const fixedIncomeOccurrenceKey = (selection: FixedIncomeSelection) => idempotencyKey("fixed-income-occurrence",
  paymentValue([selection.family, selection.binding.identity, selection.family === "tips" ? selection.binding.event.occurrenceId : selection.binding.occurrenceId]));
const fixedIncomeCommitment = (event: QualifiedFixedIncomeEvent, scope: FixedIncomeRunScope) =>
  idempotencyKey("fixed-income-observation", sha256(paymentValue([event, scope])));
const fixedIncomeIncompleteCommitment = (selection: FixedIncomeSelection, incomplete: Extract<FixedIncomeQualification, { status: "incomplete" }>, scope: FixedIncomeRunScope) =>
  idempotencyKey("fixed-income-incomplete-observation", sha256(paymentValue([selection, incomplete, scope])));

/** Verify compact committed occurrence commitments against live publishers at release. */
export function observeCommittedFixedIncomeSources(state: AuthoritativeState, selections: readonly FixedIncomeSelection[],
  scope: FixedIncomeRunScope): void {
  if (selections.length) readCommittedFixedIncomeEvents(state, selections, scope);
}

/** Only requalified commitments can supply per-lot display evidence. No
 * pending, incomplete or uncommitted issuer quotes enter the result. */
export function readCommittedFixedIncomeEvents(state: AuthoritativeState, selections: readonly FixedIncomeSelection[],
  scope: FixedIncomeRunScope): readonly QualifiedFixedIncomeEvent[] {
  const events: QualifiedFixedIncomeEvent[] = [];
  const keys = identityIndexes.get(state.identities)?.externalIdempotencyKeys ?? new Set(state.identities.externalIdempotencyKeys);
  for (const selection of selections) {
    if (!keys.has(fixedIncomeOccurrenceKey(selection))) continue;
    const refreshed = fixedIncomePostingAuthority?.qualify(selection, scope);
    const commitment = refreshed?.status === "qualified" ? fixedIncomeCommitment(refreshed.event, scope)
      : refreshed?.status === "incomplete" ? fixedIncomeIncompleteCommitment(selection, refreshed, scope) : undefined;
    if (commitment === undefined || !keys.has(commitment))
      throw new Error("FIXED_INCOME_COMMITTED_SOURCE_CHANGED");
    if (refreshed?.status === "qualified") events.push(refreshed.event);
  }
  return events;
}

/** Persist only the observation of an incomplete scheduled occurrence. No
 * journal, claim, position, basis or cash is created by this admission. */
export function retainIncompleteFixedIncomeObservation(state: AuthoritativeState, selection: FixedIncomeSelection,
  scope: FixedIncomeRunScope): Extract<FixedIncomeQualification, { status: "incomplete" }> {
  assertMedicareWriterAdmission(state);
  const observed = fixedIncomePostingAuthority?.qualify(selection, scope);
  if (observed?.status !== "incomplete") throw new Error("FIXED_INCOME_SOURCE_CHANGED_BEFORE_COMMIT");
  const candidate = cloneAuthoritativeState(state);
  registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", fixedIncomeOccurrenceKey(selection));
  registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", fixedIncomeIncompleteCommitment(selection, observed, scope));
  validateAuthoritativeState(candidate);
  commitCandidate(state, candidate);
  return observed;
}

/** Stage all effects in a single isolated state candidate. The original binder
 * supplies ordered indexation, coupon and maturity (or EE accrual/redemption).
 * No caller-supplied economic amounts are admitted to this entry point. */
export function applyFixedIncomeEventAtomically(state: AuthoritativeState, raw: FixedIncomeSelection,
  run: FixedIncomeRunScope): FixedIncomePostingResult {
  assertMedicareWriterAdmission(state);
  const authority = fixedIncomePostingAuthority;
  if (!authority) throw new Error("FIXED_INCOME_AUTHORITY_REQUIRED");
  const selection = freezePayment(raw), scope = freezePayment(run);
  const qualified = authority.qualify(selection, scope);
  if (qualified.status === "incomplete") return qualified;
  const event = qualified.event;
  authority.assertPosition(event, state);
  const positionId = domainId("position", event.identity.holdingId);
  const opening = state.positions[positionId]!;
  const lot = opening.fixedIncome!;
  const at = instant(`${event.effectiveAt}T00:00:00.000Z`);
  let candidate = cloneAuthoritativeState(state);
  registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", fixedIncomeOccurrenceKey(selection));
  registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", fixedIncomeCommitment(event, scope));
  let basis = lot.basis;
  let priorInterest = lot.previouslyRecognizedFederalInterest;
  const transactions: AccountingTransaction[] = [];
  for (const effect of event.effects) {
    const position = candidate.positions[positionId]!;
    const retiring = effect.kind === "maturity" || effect.kind === "redemption";
    const physical = effect.cashDelta.isPositive();
    registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", idempotencyKey("fixed-income-claim", effect.claimId));
    registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", idempotencyKey("fixed-income-operation", effect.operationId));
    const recognized = recognitionId(`fixed-income:${effect.claimId}`);
    if (physical || effect.recognitionFacts.some(fact => !fact.amount.isZero()))
      registerAuthoritativeIdentity(candidate.identities, "recognitionIds", recognized);
    if (physical) {
      const id = claimId(effect.claimId);
      if (candidate.obligations[id] !== undefined) throw new Error("FIXED_INCOME_DUPLICATE_CLAIM");
      const settled = settlementId(`fixed-income:${effect.claimId}`);
      registerAuthoritativeIdentity(candidate.identities, "settlementIds", settled);
      const right = createRight({ id, category: effect.kind, originatingRecognitionId: recognized,
        economicOwnerId: domainId("person", event.identity.personId), originalAmount: effect.cashDelta, recognizedAt: at, dueAt: at });
      candidate.obligations[id] = materializeClaimLifecycle({ ...right, outstandingAmount: Money.zero(USD), settlementIds: [settled] });
    }
    const legs: AccountingLegDraft[] = [];
    if (physical) legs.push({ type: "cash", posting: "debit", amount: effect.cashDelta,
      accountId: event.bank!.context.bankAccountId, cashFlowClass: retiring ? "investing" : "operating" });
    if (!effect.assetDelta.isZero() || retiring) legs.push({ type: "asset", entityId: positionId,
      posting: effect.assetDelta.isPositive() ? "debit" : "credit",
      amount: effect.assetDelta.isNegative() ? effect.assetDelta.negated() : effect.assetDelta,
      ...(retiring ? { quantity: position.quantity } : {}) });
    for (const fact of effect.recognitionFacts) {
      if (fact.amount.isZero()) continue;
      legs.push({ type: fact.amount.isNegative() ? "loss" : "income", posting: fact.amount.isNegative() ? "debit" : "credit",
        amount: fact.amount.isNegative() ? fact.amount.negated() : fact.amount,
        entityId: positionId });
    }
    if (legs.length > 0) {
      // A zero-value retirement still needs a quantity posting and a balanced journal.
      if (legs.length === 1 && legs[0]!.amount.isZero()) legs.push({ type: "equity", posting: "debit", amount: money("0") });
      const transaction = createAccountingTransaction({ id: accountingTransactionId(`fixed-income:${effect.operationId}`),
        type: `fixed_income_${effect.kind}`, date: at, legs: legs.map(createAccountingLeg) });
      candidate = stageAccountingTransaction(candidate, transaction, undefined, undefined, false, true);
      transactions.push(transaction);
    }
    if (basis === null && !effect.basisDelta.isZero()) throw new Error("FIXED_INCOME_BASIS_REQUIRED");
    if (basis !== null) basis = basis.plus(effect.basisDelta);
    const federal = effect.taxCharacter.find(fact => fact.jurisdiction === "US");
    if (event.family === "series_ee" && !retiring && priorInterest != null) {
      if (federal === undefined) priorInterest = null;
      else priorInterest = priorInterest.plus(federal.taxable);
    }
    const posted = candidate.positions[positionId]!;
    if (retiring && (!posted.carryingValue.isZero() || !posted.quantity.amount.isZero() || basis === null || !basis.isZero()))
      throw new Error("FIXED_INCOME_TERMINAL_POSITION_MISMATCH");
    candidate.positions[positionId] = { ...posted, price: posted.carryingValue,
      fixedIncome: freezePayment({ ...lot, at: event.effectiveAt, basis,
        ...(priorInterest === undefined ? {} : { previouslyRecognizedFederalInterest: priorInterest }) }) };
  }
  validateAuthoritativeState(candidate);
  const refreshed = authority.qualify(selection, scope);
  if (refreshed.status !== "qualified" || paymentValue(refreshed.event) !== paymentValue(event))
    throw new Error("FIXED_INCOME_SOURCE_CHANGED_BEFORE_COMMIT");
  commitCandidate(state, candidate);
  return Object.freeze({ status: "committed", event, transactions: Object.freeze(transactions) });
}

/** Applies a complete accounting transaction to isolated candidate state and
 * commits only after all invariants pass. Optional D2 proof registration is
 * first-posting-only; it cannot backfill an existing transaction ID. In a
 * household candidate it remains staged until that period is committed. */
const stagedNativeSsaPayments = new WeakMap<D2PostingRegistration, SsaMedicarePaymentRecord>();
export const applyAccountingTransactionAtomically = (
  state: AuthoritativeState,
  transaction: AccountingTransaction,
  proofRegistration?: D2PostingRegistration,
): void => {
  commitCandidate(state, stageAccountingTransaction(state, transaction, proofRegistration));
};

const stageAccountingTransaction = (
  state: AuthoritativeState,
  transaction: AccountingTransaction,
  proofRegistration?: D2PostingRegistration,
  mixed?: MixedSsaStage | MixedBankStage,
  stageRestrictedDeposit = false,
  fixedIncomePosting = false,
): AuthoritativeState => {
  const bankStage = mixed !== undefined && !("input" in mixed) ? mixed : undefined;
  if (mixed === undefined) assertMedicareWriterAdmission(state);
  else if ("input" in mixed) {
    const record = proofRegistration?.kind === "ssa_medicare_payment" ? stagedNativeSsaPayments.get(proofRegistration) : undefined;
    requireMedicareHistory(record?.version === "ssa-medicare-payment/v4" &&
      record.id === paymentKey(mixed.input.payable) && record.sourceInputs === mixed.input.sourceInputs &&
      samePaymentValue(record.transaction, transaction) && transaction.id === mixed.expected.payment.nativeHousehold.transactionId,
    "Archive staging is limited to the selected native SSA payment and journal");
  } else {
    const { expense } = mixed.expected;
    const recognized = state.identities.postedTransactionIds.includes(expense.recognition.id);
    requireMedicareHistory(!state.medicareRouteDueCoverage?.[mixed.expected.key] &&
      mixed.descriptor.bank.some(event => event.claimId === mixed.expected.key && event.physicalClaimId === expense.claimId) &&
      (proofRegistration === undefined
        ? !recognized && samePaymentValue(transaction, expense.recognition)
        : recognized && proofRegistration.kind === "household_domain" &&
          samePaymentValue(proofRegistration.evidence, mixed.source.bankEvidence(mixed.expected)) &&
          samePaymentValue(transaction, expense.settlement)),
    "Archive staging is limited to the selected BANK recognition and optional full settlement");
  }
  if (proofRegistration?.nativeHousehold && !approvedNativeRegistrations.delete(proofRegistration))
    d2Invalid("Native posting requires the independently qualified native transition");
  if (proofRegistration?.kind === "ssa_medicare_payment" && !proofRegistration.nativeHousehold)
    d2Invalid("SSA posting registration is native opt-in only");
  if (proofRegistration?.kind === "household_domain" && !approvedHouseholdRegistrations.delete(proofRegistration))
    d2Invalid("Household posting requires independently qualified route AND economic originals");
  if (proofRegistration?.kind === "fsa_paid_reimbursement" && proofRegistration.role === "original") {
    const fsa = fsaRestrictedIndexes.get(state);
    const scope = fsa?.bankScopes.get(fsaBankScopeKey(proofRegistration));
    if (scope && fsa?.plans.get(scope)?.head.effect.kind === "close") fsaInvalid("A closed FSA plan cannot admit a new medical payment");
    if (scope && !proofRegistration.nativeHousehold && !approvedRestrictedMedicalOriginals.delete(proofRegistration))
      fsaInvalid("Restricted medical debit requires independent Person BANK admission");
  }
  if (proofRegistration?.kind === "retirement_cash_distribution" && !approvedRetirementRegistrations.delete(proofRegistration))
    d2Invalid("Retirement posting requires the independently qualified single-writer transition");
  if (proofRegistration?.kind === "education_529_cash" && !approvedEducationCashRegistrations.delete(proofRegistration))
    d2Invalid("Education distribution requires the independently qualified single-writer transition");
  if (proofRegistration?.kind === "education_529_roth" && !approvedEducationRothRegistrations.delete(proofRegistration))
    d2Invalid("Education Roth transfer requires the independently qualified single-writer transition");
  if (proofRegistration?.kind === "workplace_cash_original" && !approvedWorkplaceCashRegistrations.delete(proofRegistration))
    d2Invalid("Workplace deposit requires the independently qualified single-writer transition");
  if (proofRegistration?.kind === "ira_conversion_original" && !approvedIraConversionRegistrations.delete(proofRegistration))
    d2Invalid("IRA conversion requires the independently qualified single-writer transition");
  if (proofRegistration?.kind === "payroll_health_deduction" && !approvedPayrollHealthRegistrations.delete(proofRegistration))
    d2Invalid("Payroll health posting requires independently qualified original wage authority");
  if (proofRegistration?.kind === "heloc_phase_service" && !approvedHelocRegistrations.delete(proofRegistration))
    d2Invalid("HELOC posting requires independently qualified source and actual BANK evidence");
  if (proofRegistration?.kind === "fixed_loan_original" && !approvedFixedLoanRegistrations.delete(proofRegistration))
    d2Invalid("Fixed loan posting requires independently qualified original evidence");
  if (proofRegistration?.kind === "consumer_debt_original" && !approvedConsumerDebtRegistrations.delete(proofRegistration))
    d2Invalid("Consumer debt posting requires independently qualified original evidence");
  assertBalanced(transaction);
  const candidate = mixed === undefined ? cloneAuthoritativeState(state) : forkIndexedExecutionState(state, undefined, false);
  registerAuthoritativeIdentity(candidate.identities, "postedTransactionIds", transaction.id);
  if (proofRegistration?.kind === "consumer_debt_original" && proofRegistration.evidence.cardRecognition !== undefined)
    registerAuthoritativeIdentity(candidate.identities, "recognitionIds", proofRegistration.evidence.cardRecognition.id);
  if (proofRegistration?.kind === "consumer_debt_original" && proofRegistration.role === "original" &&
      proofRegistration.evidence.claim !== undefined) {
    const { claim, liabilityId, chargeLiabilityId, query, cardRecognition } = proofRegistration.evidence;
    if (claim.settlementId !== undefined || String(claim.recognitionId) !== transaction.id ||
        (chargeLiabilityId === undefined && claim.recognitionId !== cardRecognition?.id))
      d2Invalid("An original charge must create its own unsettled recognition claim");
    if (cardRecognition === undefined) registerAuthoritativeIdentity(candidate.identities, "recognitionIds", claim.recognitionId);
    const owner = query.binding.legalOwnerId;
    candidate.obligations[claim.claimId] = createObligation({ id: claim.claimId, originatingRecognitionId: claim.recognitionId,
      category: chargeLiabilityId === undefined ? "issuer_card_charge" : "issuer_heloc_charge",
      economicOwnerId: domainId(owner === query.binding.householdId ? "household" : "person", owner),
      balanceEntityId: chargeLiabilityId ?? liabilityId, originalAmount: transaction.legs[0]!.amount, recognizedAt: transaction.date,
      ...(transaction.traceRefs === undefined ? {} : { traceRefs: transaction.traceRefs }) }, authoritativeClaimHistory(candidate));
  }
  if (proofRegistration?.kind === "consumer_debt_original" && proofRegistration.role === "settlement") {
    const proof = proofRegistration.evidence;
    const cash = transaction.legs.find(leg => leg.type === "cash") ?? d2Invalid("Debt settlement requires the authorized cash leg");
    if (cash.type !== "cash") return d2Invalid("Debt settlement requires a BANK debit");
    const at = transaction.date;
    const allocations = proof.cardChargeSettlements ?? (proof.claim === undefined ? [] : [proof.claim]);
    let unallocated = cash.amount;
    let available = candidate.accounts[cash.accountId]!.cash;
    for (const allocation of allocations) {
      const claim = candidate.obligations[allocation.claimId] ?? d2Invalid("Debt settlement lacks its original claim");
      const id = allocation.settlementId ?? d2Invalid("Debt settlement lacks its settlement identity");
      const chargeLegAmount = transaction.legs.find(leg => leg.type === "liability" && leg.entityId === claim.balanceEntityId)?.amount
        ?? d2Invalid("Debt settlement must debit its original charge balance");
      const claimAmount = allocation.settledAmount ?? chargeLegAmount;
      if (claimAmount.compare(chargeLegAmount) > 0 || claimAmount.compare(unallocated) > 0)
        return d2Invalid("Debt settlement allocation exceeds its liability or BANK debit");
      const policy = createFundingPolicy({ id: fundingPolicyId(`issuer-debt-service:${id}`),
        orderedSources: [{ kind: "cash_account", accountId: cash.accountId }], allowPartial: false, insufficientFundsBehavior: "unfunded" });
      const proposal = createSettlementProposal({ id: settlementProposalId(`issuer-debt-service:${id}`), claimId: claim.id,
        requestedAmount: claimAmount, requestedAt: at, fundingPolicyId: policy.id }, claim);
      const funded = resolveFunding(proposal, claim, policy, { [cash.accountId]: available }, at);
      if (!isAcceptedFundingResolution(funded)) return d2Invalid("Debt settlement lacks sufficient selected BANK funding");
      const settlement = createSettlement({ id, settledAt: at }, funded, claim, candidate.identities.settlementIds);
      candidate.obligations[claim.id] = applySettlement(claim, settlement);
      registerAuthoritativeIdentity(candidate.identities, "settlementIds", settlement.id);
      available = available.minus(claimAmount);
      unallocated = unallocated.minus(claimAmount);
    }
  }
  if (proofRegistration?.kind === "consumer_debt_original" && proofRegistration.evidence.principalSettlementId !== undefined)
    registerAuthoritativeIdentity(candidate.identities, "settlementIds", proofRegistration.evidence.principalSettlementId);

  for (const leg of transaction.legs) {
    const signedAmount = leg.posting === "debit" ? leg.amount : leg.amount.negated();
    if (leg.type === "cash") {
      const account = candidate.accounts[leg.accountId];
      if (account === undefined) return stateTargetMissing(transaction, "account", leg.accountId);
      account.cash = account.cash.plus(signedAmount);
    } else if (leg.type === "liability") {
      const liability = candidate.liabilities[leg.entityId];
      if (liability === undefined) return stateTargetMissing(transaction, "liability", leg.entityId);
      liability.balance = liability.balance.minus(signedAmount);
    } else if (leg.type === "asset") {
      const position = candidate.positions[leg.entityId];
      if (position === undefined) return stateTargetMissing(transaction, "position", leg.entityId);
      if (position.fixedIncome !== undefined && !fixedIncomePosting) throw new Error("FIXED_INCOME_ISSUER_POSTING_REQUIRED");
      position.carryingValue = position.carryingValue.plus(signedAmount);
      if (leg.quantity !== undefined) {
        position.quantity = leg.posting === "debit"
          ? position.quantity.plus(leg.quantity)
          : position.quantity.minus(leg.quantity);
      }
    } else if (leg.type === "contingent") {
      const position = candidate.positions[leg.entityId];
      if (position === undefined) return stateTargetMissing(transaction, "position", leg.entityId);
      if (position.fixedIncome !== undefined) throw new Error("FIXED_INCOME_CONTINGENT_POSITION_UNSUPPORTED");
      const entry = candidate.contingentPositions?.[leg.entityId] ?? { positionId: leg.entityId, quantity: new Quantity(decimal("0"), position.quantity.unit), carryingValue: Money.zero(leg.amount.currency) };
      candidate.contingentPositions = { ...candidate.contingentPositions, [leg.entityId]: {
        ...entry, carryingValue: entry.carryingValue.plus(signedAmount),
        quantity: leg.quantity === undefined ? entry.quantity : leg.posting === "debit" ? entry.quantity.plus(leg.quantity) : entry.quantity.minus(leg.quantity),
      } };
    }
  }

  if (proofRegistration !== undefined) {
    if (proofRegistration.kind === "ssa_medicare_payment") {
      const record = stagedNativeSsaPayments.get(proofRegistration) ?? d2Invalid("Native SSA record must be staged by its claim writer");
      stagedNativeSsaPayments.delete(proofRegistration);
      const receipts = candidate.ssaMedicarePayments ?? indexedRecord(new PersistentStringIndex<SsaMedicarePaymentRecord>(), false, undefined, freezePayment).record;
      receipts[record.id] = record;
      candidate.ssaMedicarePayments = receipts;
    }
    const proof = freezePayment<D2PostedTransactionProof>({ schemaVersion: "d2-shared/posted-transaction/v1",
      writer: "applyAccountingTransactionAtomically/v1", registration: proofRegistration, transaction });
    // Retirement checks the new proof and its matching journal together when
    // the candidate indexes advance below. Native proofs also wait for their
    // attached records to be staged.
    // The private mixed BANK stage adds coverage and immediately validates
    // this same proof with the full state and its live source observation.
    if (bankStage === undefined && proofRegistration.nativeHousehold === undefined && proofRegistration.kind !== "retirement_cash_distribution")
      validateD2Posting(candidate, transaction.id, proof);
    generatedD2PostingProofs.add(proof);
    const archive = candidate.d2PostedTransactions ?? createD2PostingRecord(new PersistentStringIndex<D2PostedTransactionProof>());
    archive[transaction.id] = proof;
    candidate.d2PostedTransactions = archive;
    const commitment = d2PostingKey(proof);
    if (mixed !== undefined) mixedPostingCommitments.set(proof, commitment);
    registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", commitment);
    if (proofRegistration.kind === "household_domain" && proofRegistration.evidence.version === "household-domain-posting/v3") {
      const { fsa, context } = proofRegistration.evidence;
      const qualified = qualifyFsaRestrictedEvent(fsa, context, context);
      if (qualified.effect.kind !== "employee") fsaInvalid("Composed payroll requires an employee funding event");
      appendFsaRestrictedEvent(candidate, fsa, context, qualified);
    }
    if (proof.registration.kind === "retirement_cash_distribution") {
      const d = proof.registration.distribution;
      for (const id of retirementKeys(d)) registerAuthoritativeIdentity(candidate.identities, "externalIdempotencyKeys", id);
      generatedRetirementRecords.add(d);
      const journal = candidate.retirementDistributionAllocations ?? cloneRetirementRecord({});
      journal[d.transactionId] = d;
      candidate.retirementDistributionAllocations = journal;
    }
  }
  const staged = proofRegistration?.kind === "ssa_medicare_payment"
    ? candidate.ssaMedicarePayments?.[proofRegistration.paymentKey] : undefined;
  if (mixed !== undefined && "input" in mixed) {
    requireMedicareHistory(staged && candidate.d2PostedTransactions?.[transaction.id], "Mixed SSA must post before due coverage");
    appendMixedSsaCoverage(candidate, mixed, staged);
  }
  // The private BANK transition must attach due coverage before authoritative
  // validation can admit the candidate. The regular proof guards ran above.
  if (bankStage !== undefined || stageRestrictedDeposit) return candidate;
  if (staged !== undefined && isNativeSsaMedicareOriginalInput(staged.sourceInputs)) {
    stagingNativeSsaReceipt.set(candidate, staged);
    try { validateAuthoritativeState(candidate, transaction.id); }
    finally { stagingNativeSsaReceipt.delete(candidate); }
  } else if (mixed !== undefined && "input" in mixed) {
    validateState(candidate, transaction.id, mixed.source);
  } else validateAuthoritativeState(candidate, transaction.id);
  return candidate;
};

function appendMixedSsaCoverage(state: AuthoritativeState, { descriptor, expected }: MixedSsaStage,
  payment: SsaMedicarePaymentRecord): void {
  appendMixedMedicareCoverage(state, descriptor, expected.key, {
    version: medicareDueNamespace, monthKey: descriptor.monthKey, eventAt: payment.transaction.date, kind: "ssa",
    paymentClaimId: claimId(payment.payable.paymentId), paymentKey: payment.id, transactionId: payment.transaction.id,
    positivePartClaimIds: payment.requests.map(request => request.claim.id).sort(),
  });
}

function appendMixedMedicareCoverage(state: AuthoritativeState, descriptor: MedicareRouteMonthDescriptor,
  key: string, coverage: MedicareRouteDueRecord): void {
  const months = checkpointIndex(state, "medicareRouteMonths") as PersistentStringIndex<MedicareRouteMonthDescriptor>;
  const rows = checkpointIndex(state, "medicareRouteDueCoverage") as PersistentStringIndex<MedicareRouteDueRecord>;
  requireMedicareHistory(!rows.has(key), "Mixed Medicare due coverage already exists");
  if (!months.has(descriptor.monthKey)) {
    months.set(descriptor.monthKey, descriptor);
    registerAuthoritativeIdentity(state.identities, "externalIdempotencyKeys", medicareRouteMonthCommitmentKey(descriptor.monthKey, descriptor));
  }
  const row = freezePayment(coverage);
  rows.set(key, row);
  registerAuthoritativeIdentity(state.identities, "externalIdempotencyKeys", medicareRouteDueCommitmentKey(key, row));
  Object.assign(state, { medicareRouteMonths: readOnlyMedicareIndex(months), medicareRouteDueCoverage: readOnlyMedicareIndex(rows) });
}

export const serializeAuthoritativeIdentityRegistry = (
  registry: AuthoritativeIdentityRegistry,
): Readonly<Record<IdentityKind, readonly string[]>> => Object.freeze({
  postedTransactionIds: Object.freeze([...registry.postedTransactionIds].sort()),
  recognitionIds: Object.freeze([...registry.recognitionIds].sort()),
  settlementIds: Object.freeze([...registry.settlementIds].sort()),
  generatedOccurrenceKeys: Object.freeze([...registry.generatedOccurrenceKeys].sort()),
  externalIdempotencyKeys: Object.freeze([...registry.externalIdempotencyKeys].sort()),
});
