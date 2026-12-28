export type ValidationSeverity = "error" | "warning" | "info";

export * from "./performance.js";

/** Bounded causal coordinates. Never copy source records or input fingerprints. */
export interface FailureScope {
  readonly recordIndex?: number;
  readonly comparisonLeg?: number;
  readonly comparisonRunId?: string;
  readonly scenarioId?: string;
  readonly taxYear?: string;
  readonly jurisdiction?: string;
  readonly operation?: string;
  readonly at?: string;
  readonly factsYear?: string;
  readonly character?: string;
  readonly personId?: string;
  readonly householdId?: string;
  readonly sponsorId?: string;
  readonly accountId?: string;
  readonly positionId?: string;
  readonly operationId?: string;
  readonly fundingId?: string;
  readonly allocationId?: string;
  readonly incomeId?: string;
  readonly method?: string;
  readonly ruleId?: string;
  readonly ruleKind?: string;
  readonly requirement?: string;
  readonly effectiveFrom?: string;
  readonly effectiveUntil?: string;
}
export interface ValidationIssue extends FailureScope {
  readonly severity: ValidationSeverity;
  readonly code: string;
  readonly message: string;
  readonly entityType?: string;
  readonly entityId?: string;
  readonly fieldPath?: string;
  readonly relatedIds?: readonly string[];
}

export const validationIssue = (issue: ValidationIssue): ValidationIssue => Object.freeze({
  ...issue,
  ...(issue.relatedIds === undefined ? {} : { relatedIds: Object.freeze([...issue.relatedIds]) }),
});

export class ValidationError extends Error {
  readonly issues: readonly ValidationIssue[];

  constructor(issues: ValidationIssue | readonly ValidationIssue[]) {
    const normalized = Array.isArray(issues) ? issues : [issues];
    const frozen = Object.freeze(normalized.map(validationIssue));
    super(frozen.map((issue) => issue.message).join("; "));
    this.name = "ValidationError";
    this.issues = frozen;
  }
}

export function failValidation(issue: ValidationIssue | readonly ValidationIssue[]): never {
  throw new ValidationError(issue);
}

export const issueCodes = Object.freeze({
  accountingUnbalanced: "ACCOUNTING_UNBALANCED",
  accountingNegativeLegAmount: "ACCOUNTING_NEGATIVE_LEG_AMOUNT",
  accountingPrecisionInvalid: "ACCOUNTING_PRECISION_INVALID",
  accountingTargetMissing: "ACCOUNTING_TARGET_MISSING",
  duplicateTransaction: "DUPLICATE_TRANSACTION",
  duplicateRecognition: "DUPLICATE_RECOGNITION",
  duplicateSettlement: "DUPLICATE_SETTLEMENT",
  duplicateGeneratedOccurrence: "DUPLICATE_GENERATED_OCCURRENCE",
  duplicateExternalIdempotencyKey: "DUPLICATE_EXTERNAL_IDEMPOTENCY_KEY",
  claimInvariantInvalid: "CLAIM_INVARIANT_INVALID",
  settlementClaimNotFound: "SETTLEMENT_CLAIM_NOT_FOUND",
  settlementAmountInvalid: "SETTLEMENT_AMOUNT_INVALID",
  settlementExceedsOutstanding: "SETTLEMENT_EXCEEDS_OUTSTANDING",
  settlementCurrencyMismatch: "SETTLEMENT_CURRENCY_MISMATCH",
  settlementBeforeRecognition: "SETTLEMENT_BEFORE_RECOGNITION",
  settlementBeforeProposal: "SETTLEMENT_BEFORE_PROPOSAL",
  settlementBeforeFunding: "SETTLEMENT_BEFORE_FUNDING",
  settlementProposalNotAuthoritative: "SETTLEMENT_PROPOSAL_NOT_AUTHORITATIVE",
  fundingNotAuthoritative: "FUNDING_NOT_AUTHORITATIVE",
  settlementNotAuthoritative: "SETTLEMENT_NOT_AUTHORITATIVE",
  settlementLiabilityTargetInvalid: "SETTLEMENT_LIABILITY_TARGET_INVALID",
  fundingBeforeProposal: "FUNDING_BEFORE_PROPOSAL",
  fundingPolicyInvalid: "FUNDING_POLICY_INVALID",
  fundingSourceNotFound: "FUNDING_SOURCE_NOT_FOUND",
  fundingCurrencyMismatch: "FUNDING_CURRENCY_MISMATCH",
  liquidityShortfall: "LIQUIDITY_SHORTFALL",
  negativeCashInvariant: "NEGATIVE_CASH_INVARIANT",
  negativeLiabilityInvariant: "NEGATIVE_LIABILITY_INVARIANT",
  negativePositionInvariant: "NEGATIVE_POSITION_INVARIANT",
  stateEntityIdentityMismatch: "STATE_ENTITY_IDENTITY_MISMATCH",
  stateTargetNotFound: "STATE_TARGET_NOT_FOUND",
  runBaseCurrencyMismatch: "RUN_BASE_CURRENCY_MISMATCH",
  invalidRunContext: "INVALID_RUN_CONTEXT",
  observedFactAfterDataCutoff: "OBSERVED_FACT_AFTER_DATA_CUTOFF",
  invalidProvenance: "INVALID_PROVENANCE",
  invalidRunCompletionResult: "INVALID_RUN_COMPLETION_RESULT",
  unsupportedModelFormat: "UNSUPPORTED_MODEL_FORMAT",
  unsupportedFinancialSpecification: "UNSUPPORTED_FINANCIAL_SPECIFICATION",
  modelDocumentInvalid: "MODEL_DOCUMENT_INVALID",
  modelMigrationRequired: "MODEL_MIGRATION_REQUIRED",
  modelMigrationUnavailable: "MODEL_MIGRATION_UNAVAILABLE",
  modelVersionMismatch: "MODEL_VERSION_MISMATCH",
  primitiveUnknown: "PRIMITIVE_UNKNOWN",
  primitiveNotImplemented: "PRIMITIVE_NOT_IMPLEMENTED",
  primitiveInputInvalid: "PRIMITIVE_INPUT_INVALID",
  primitiveParametersInvalid: "PRIMITIVE_PARAMETERS_INVALID",
  primitiveStateInvalid: "PRIMITIVE_STATE_INVALID",
  primitiveTemporalConfigurationInvalid: "PRIMITIVE_TEMPORAL_CONFIGURATION_INVALID",
  primitiveCompositionIncompatible: "PRIMITIVE_COMPOSITION_INCOMPATIBLE",
  timelinePeriodPlanInvalid: "TIMELINE_PERIOD_PLAN_INVALID",
  timelineWorkInvalid: "TIMELINE_WORK_INVALID",
  primitiveRuntimeStateInvalid: "PRIMITIVE_RUNTIME_STATE_INVALID",
  verticalSlice2InputInvalid: "VERTICAL_SLICE_2_INPUT_INVALID",
  verticalSlice2EventReferenceInvalid: "VERTICAL_SLICE_2_EVENT_REFERENCE_INVALID",
  verticalSlice3InputInvalid: "VERTICAL_SLICE_3_INPUT_INVALID",
  verticalSlice4InputInvalid: "VERTICAL_SLICE_4_INPUT_INVALID",
  liabilityConfigurationUnsupported: "LIABILITY_CONFIGURATION_UNSUPPORTED",
  duplicateStableIdentity: "DUPLICATE_STABLE_IDENTITY",
  ruleDefinitionInvalid: "RULE_DEFINITION_INVALID",
  ruleInputInvalid: "RULE_INPUT_INVALID",
  ruleReferenceNotFound: "RULE_REFERENCE_NOT_FOUND",
  ruleNotActive: "RULE_NOT_ACTIVE",
  ruleAmbiguous: "RULE_AMBIGUOUS",
  ruleTargetMismatch: "RULE_TARGET_MISMATCH",
  contributionLimitApplied: "CONTRIBUTION_LIMIT_APPLIED",
  productOperationNotAllowed: "PRODUCT_OPERATION_NOT_ALLOWED",
  scenarioDefinitionInvalid: "SCENARIO_DEFINITION_INVALID",
  scenarioReferenceNotFound: "SCENARIO_REFERENCE_NOT_FOUND",
  scenarioInheritanceCycle: "SCENARIO_INHERITANCE_CYCLE",
  scenarioOverlayConflict: "SCENARIO_OVERLAY_CONFLICT",
  scenarioOverlayTargetNotFound: "SCENARIO_OVERLAY_TARGET_NOT_FOUND",
  scenarioChangeUnsupported: "SCENARIO_CHANGE_UNSUPPORTED",
  scenarioComparisonIncompatible: "SCENARIO_COMPARISON_INCOMPATIBLE",
  scenarioStochasticUnsupported: "SCENARIO_STOCHASTIC_UNSUPPORTED",
} as const);
