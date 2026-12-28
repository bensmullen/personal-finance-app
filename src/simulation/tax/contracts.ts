import type { AccountId } from "../../accounting/index.js";
import type { FundingPolicy } from "../../funding/index.js";
import type { DomainId } from "../../identity/index.js";
import type { CalculationTraceRef } from "../../lineage/index.js";
import type { FilingStatus, TaxCoreRule, TaxIncomeFacts, TaxJurisdictionFacts } from "../../rules/tax/contracts.js";
import type { CivilDate, Instant } from "../../time/index.js";
import type { Money } from "../../values/index.js";
import { canonicalSerialize } from "../run.js";
import { immutableConfiguration } from "../r3/compiledHousehold.js";
import type { PayrollHealthDeductionEvidence } from "../../state/index.js";
export type { PayrollHealthSourceBinding, PayrollHealthDeductionEvidence, AppliedPayrollHealthWageBase } from "../../state/index.js";

/** Shared payroll/accrual identity; never open a second withholding position. */
export { taxBalanceIds } from "../../state/index.js";

/** Explicit projected election, not evidence of an actual future remittance. */
export interface PayrollWithholdingElection {
  readonly id: string;
  readonly version: "payroll-withholding/v1";
  readonly incomeId: string;
  readonly ownerId: string;
  readonly employerId: string;
  readonly depositAccountId: AccountId;
  readonly jurisdiction: string;
  readonly start: Instant;
  readonly end?: Instant;
  readonly provenance: string;
  readonly userConfirmed: true;
  readonly calculation: { readonly kind: "fixed"; readonly amount: Money } | { readonly kind: "percent_gross"; readonly rate: string };
}

/** Produced only by a committed balanced paycheck candidate, including explicit zero. */
export interface PayrollWithholdingEvidence {
  readonly healthDeduction?: PayrollHealthDeductionEvidence;
  readonly fsa?: import("../d2/integration/healthShared/contracts.js").FsaEventReference;
  readonly incomeId: string;
  readonly ownerId: string;
  readonly employerId: string;
  readonly at: Instant;
  readonly occurrenceId: string;
  readonly transactionId: string;
  readonly gross: Money;
  readonly employeeContributions: Money;
  readonly takeHomeCash: Money;
  readonly depositAccountId: AccountId;
  readonly credits: readonly { readonly electionId: string; readonly jurisdiction: string; readonly taxYear: string; readonly amount: Money; readonly traceRefs: readonly CalculationTraceRef[] }[];
}

export interface TaxFactInterval { readonly effective_date: string; readonly expiration_date?: string }
export interface ResidenceTaxPeriod extends TaxFactInterval {
  readonly state_jurisdiction: string;
  readonly local_jurisdiction?: string;
  readonly municipality?: string;
  readonly psd_code?: string;
}
export interface WorkTaxAllocation extends ResidenceTaxPeriod { readonly allocation: string }
export interface TaxEligibilityPeriod extends TaxFactInterval { readonly key: string; readonly value: boolean }
export interface CompiledTaxIncome {
  readonly employerId?: string;
  readonly id: string;
  readonly ownerId: string;
  readonly incomeType: string;
  readonly taxCharacter: string;
  readonly grossOrNet?: string;
  readonly start: string;
  readonly end?: string;
  readonly residence: readonly ResidenceTaxPeriod[];
  readonly work: readonly WorkTaxAllocation[];
  readonly eligibility: readonly TaxEligibilityPeriod[];
}
export interface TaxPaymentInstruction {
  readonly priority?: number;
  readonly id: string;
  readonly jurisdiction: string;
  readonly at: Instant;
  readonly amount: Money;
  readonly kind: "withholding" | "estimated";
}
export interface TaxSettlementInstruction {
  readonly priority?: number;
  readonly id: string;
  readonly jurisdiction: string;
  readonly taxYear: string;
  readonly at: Instant;
}
/** One modeled household filing unit; annual facts apply to the entire year. */
export interface AnnualHouseholdFilingStatus {
  readonly householdId: string;
  readonly taxYear: string;
  readonly status: "known" | "missing" | "true_conflict";
  readonly value?: FilingStatus;
  readonly sources: readonly { readonly id: string; readonly label: string; readonly value: string; readonly provenance: string; readonly ruleVersion: string }[];
  readonly repairPersonId?: string;
}
/** Explicit compiler selection persisted with the executable run/scenario basis. */
export interface ProjectedCurrentLawAssumption {
  readonly version: "projected-current-law/v1";
  readonly selection: "projectedCurrentLawThrough";
  readonly modelId: string;
  readonly householdId: string;
  /** Exclusive date boundary; nominal carry-forward never implies enacted law. */
  readonly through: string;
  readonly catalogFingerprint: string;
}
export interface ProjectedTaxLawQualification {
  readonly assumption?: ProjectedCurrentLawAssumption;
  readonly catalogFingerprint: string;
  readonly ruleId: string;
  readonly ruleVersion: string;
  readonly baseRuleId: string;
  readonly baseRuleVersion: string;
  readonly baseYear: number;
  readonly effectiveFrom: Instant;
  readonly effectiveUntil: Instant;
}
export interface HouseholdTaxInput {
  readonly benefitPeople?: readonly { readonly personId: string; readonly residence: readonly ResidenceTaxPeriod[]; readonly eligibility: readonly TaxEligibilityPeriod[] }[];
  readonly payrollWithholding?: readonly PayrollWithholdingElection[];
  readonly projectedCurrentLawAssumption?: ProjectedCurrentLawAssumption;
  readonly domainOperations?: readonly { readonly id: string; readonly at: Instant }[];
  readonly accountTaxTreatments?: Readonly<Record<string, string>>;
  readonly taxRuleReferences?: readonly { readonly id: string; readonly jurisdiction: string; readonly taxType: string; readonly effective_date: string; readonly expiration_date?: string; readonly embeddedDefinition: boolean }[];
  readonly simulationStart?: Instant;
  readonly catalog: readonly TaxCoreRule[];
  readonly filingStatus?: FilingStatus;
  /** Absent only for the historical fixed-status v1 execution contract. */
  readonly filingStatuses?: Readonly<Record<string, AnnualHouseholdFilingStatus>>;
  readonly ownerId: DomainId<string>;
  readonly incomes: readonly CompiledTaxIncome[];
  readonly eligibility: readonly TaxEligibilityPeriod[];
  readonly fundingPolicy?: FundingPolicy;
  readonly refundAccountId?: AccountId;
  readonly payments: readonly TaxPaymentInstruction[];
  readonly settlements?: readonly TaxSettlementInstruction[];
  readonly diagnostics: readonly TaxCapabilityDiagnostic[];
}
import type { FailureScope } from "../../diagnostics/index.js";
export interface TaxCapabilityDiagnostic extends FailureScope {
  readonly relatedIds?: readonly string[];
  readonly fieldPath?: string;
  readonly projectedLaw?: ProjectedTaxLawQualification;
  readonly taxYear?: string;
  readonly severity: "warning";
  readonly code: "PFA-TAX-008" | "PFA-TAX-009";
  readonly message: string;
  readonly entityType: "tax_capability";
  readonly entityId?: string;
  readonly jurisdiction?: string;
  readonly category: string;
  readonly affectedOutputs: readonly string[];
}
export interface OutputTaxCapability {
  readonly dependency: "tax_independent" | "tax_affected";
  readonly status: "complete" | "incomplete";
  readonly diagnostics: readonly TaxCapabilityDiagnostic[];
}
export type TaxOutputCapabilities = Readonly<Record<string, OutputTaxCapability>>;
const diagnosticSnapshots = new WeakSet<TaxCapabilityDiagnostic>();
/** Only this deep-copy boundary establishes memoizable diagnostic identity. */
export const isTaxDiagnosticSnapshot = (diagnostic: TaxCapabilityDiagnostic): boolean => diagnosticSnapshots.has(diagnostic);
/** Exact, calculation-local equality keys; published diagnostics stay intact. */
export const createTaxDiagnosticKey = () => {
  const catalogs = new Map<string, number>();
  const token = (value: string): number => {
    let id = catalogs.get(value);
    if (id === undefined) { id = catalogs.size; catalogs.set(value, id); }
    return id;
  };
  return (diagnostic: TaxCapabilityDiagnostic): string => {
    const law = diagnostic.projectedLaw;
    if (law === undefined) return canonicalSerialize(diagnostic);
    // Catalog identities are complete canonical content strings, not digests.
    // Intern them by exact string equality rather than copying/escaping the
    // entire catalog twice into each diagnostic's temporary deduplication key.
    return canonicalSerialize({ ...diagnostic, projectedLaw: { ...law,
      catalogFingerprint: token(law.catalogFingerprint),
      ...(law.assumption === undefined ? {} : { assumption: { ...law.assumption,
        catalogFingerprint: token(law.assumption.catalogFingerprint) } }),
    } });
  };
};
export const taxAffectedOutputs = Object.freeze(["cash", "investmentValue", "assets", "totalAssets", "liabilities", "totalLiabilities", "netWorth", "statementExpenses", "netIncome", "operatingCashFlow", "investingCashFlow", "financingCashFlow", "investmentContributionPrincipal", "contributionPrincipal", "investmentFees", "debtPrincipalReduction", "principalReduction", "endingPrincipal", "outstandingInterest", "interestExpense", "debtBalances", "fees", "gains", "unrealizedGain", "expenseCashSettlement", "outstandingExpenseObligations", "constraintOutcomes", "liquidityShortfalls"]);
export const taxDiagnostic = (category: string, message: string, jurisdiction?: string, entityId?: string): TaxCapabilityDiagnostic => Object.freeze({
  severity: "warning", code: "PFA-TAX-009", entityType: "tax_capability", category, message,
  ...(jurisdiction === undefined ? {} : { jurisdiction }), ...(entityId === undefined ? {} : { entityId }), affectedOutputs: taxAffectedOutputs,
});
/** Fail closed for legacy warnings, unknown categories and unbound projected rules. */
export const isNonblockingProjectedTaxLaw = (diagnostic: TaxCapabilityDiagnostic, selection?: ProjectedCurrentLawAssumption): boolean => {
  const law = diagnostic.projectedLaw, bound = law?.assumption;
  return diagnostic.category === "projected_current_law" && diagnostic.code === "PFA-TAX-009" &&
    selection != null && bound != null && bound.version === "projected-current-law/v1" &&
    bound.selection === "projectedCurrentLawThrough" && bound.version === selection.version &&
    bound.selection === selection.selection && bound.modelId === selection.modelId && bound.householdId === selection.householdId &&
    bound.through === selection.through && bound.catalogFingerprint === selection.catalogFingerprint &&
    law != null && law.catalogFingerprint === selection.catalogFingerprint &&
    diagnostic.jurisdiction !== undefined && law.effectiveFrom < law.effectiveUntil &&
    law.effectiveUntil <= `${selection.through}T00:00:00.000Z`;
};
export const taxOutputCapabilities = (diagnostics: readonly TaxCapabilityDiagnostic[], selection?: ProjectedCurrentLawAssumption): TaxOutputCapabilities => {
  const snapshots = immutableConfiguration(diagnostics);
  for (const diagnostic of snapshots) diagnosticSnapshots.add(diagnostic);
  // Every tax-affected field has precisely the same capability semantics and
  // diagnostic sequence. Share the immutable value rather than cloning this
  // potentially long annual warning history once per output per period.
  const affected: OutputTaxCapability = Object.freeze({
    dependency: "tax_affected",
    status: snapshots.some(diagnostic => !isNonblockingProjectedTaxLaw(diagnostic, selection)) ? "incomplete" : "complete",
    diagnostics: snapshots,
  });
  return Object.freeze(Object.fromEntries([
    ...taxAffectedOutputs.map(field => [field, affected]),
    ...["statementIncome", "recurringIncomeRecognized", "recurringExpenseRecognized", "currentPosition"].map(field => {
      const applicable = snapshots.filter(diagnostic => diagnostic.affectedOutputs.includes(field));
      return [field, Object.freeze({ dependency: "tax_independent", status: applicable.length ? "incomplete" : "complete", diagnostics: Object.freeze(applicable) })];
    }),
  ]));
};
export interface RecognizedTaxEconomics {
  readonly operationScope?: { readonly operation: string; readonly relatedIds: readonly string[] };
  readonly federalOnly?: true;
  readonly iraCloseout?: { readonly personId: string; readonly taxYear: number; readonly sourceId: string; readonly remainingBasis: Money;
    /** Annual principal allocations of committed conversions. Separate original law and
     * pool history are required to apply Roth distribution ordering or recapture. */
    readonly conversionVintages?: readonly { readonly transactionId: string; readonly effectiveAt: CivilDate;
      readonly sourceAccountId: string; readonly destinationAccountId: string;
      readonly taxablePrincipal: Money; readonly nontaxablePrincipal: Money }[];
  };
  /** Compact independently qualified instrument identity for annual signed OID reconciliation. */
  readonly fixedIncome?: { readonly family: "tips" | "series_ee"; readonly personId: string; readonly lotId: string;
    readonly basisId: string; readonly character: string };
  readonly exemptInterestForProvisionalIncome?: Money;
  readonly retirementBenefit?: { readonly kind: "ssa" | "pension"; readonly personId: string; readonly gross: Money;
    readonly basisRecovered?: Money; readonly basisLaw?: { readonly method: "simplified_method"; readonly ruleSnapshotId: string; readonly ruleVersion: string };
    readonly withholdingJurisdictions: readonly string[] };
  /** Bounded ordinary lump-sum term-life proceeds excluded from federal gross income. */
  readonly excludedFederalTermLifeBenefit?: Money;
  /** Treasury interest remains in the federal base and is excluded from state/local bases. */
  readonly exemptStateLocalInterest?: Money;
  readonly sourceId: string;
  readonly at: Instant;
  readonly income: TaxIncomeFacts;
  readonly facts: TaxJurisdictionFacts;
  readonly allocation: string;
  readonly traceRefs: readonly CalculationTraceRef[];
}
