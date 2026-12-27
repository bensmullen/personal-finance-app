import { compileHouseholdKernel, applyHouseholdExecutionOverlay, canonicalDescriptorOrder, type CompiledHouseholdKernel, type HouseholdExecutionOverlay } from "./r3/compiledHousehold.js";
import { indexPreparedOperations, operationRuntime, restoreOperationRuntime, type OperationState, type PreparedOperationParticipant } from "./r3/operations.js";
import { householdDomainParticipants, type HouseholdOperationFacts } from "./r3/domainOperations.js";
import { summarizeHouseholdPeriod, type HouseholdForecastSummaryPeriod } from "./r3/forecastSummary.js";
import { createHouseholdSummaryPeriod } from "./r3/summaryPeriod.js";
import { realizedMortgageLoans } from "./mortgageLifecycle.js";
import { SummaryOperationSink, type SummaryAccountingEvidence } from "./r3/summarySink.js";
import { firstDependencyOrder, indexReachability, indexSequencingInstants } from "./r3/ordering.js";
import { compareReachableStates, createReachableStateCounters } from "./r3/reachableStates.js";
import { fixedLoanDebitDenial } from "./d2/integration/fixedLoanOriginalBridge/bank.js";
import { createDebtPeriodObservations, recheckDebtObservationPhase, withFixedLoanOriginalObservations, withoutDebtObservationCapture } from "./d2/integration/fixedLoanOriginalBridge/observation.js";
import { hasBoundConsumerDebt, hasCurrentRevolvingDebt } from "./d2/integration/b1Shared/references.js";
import { assertIssuerCardMinimumOwner, issuerCardMinimumEvidence, revolvingDebtBalances } from "./d2/integration/b1Shared/execution.js";
import { registerConsumerDebtPreparationReader } from "./d2/integration/b1Shared/preparation.js";
import { planPremiumGuardDispatch, qualifyPremiumGuardPayrollRows } from "./d2/integration/aftertaxPremiums/index.js";
import { assertFsaCashFactoryIdentity, installFsaCashPreparationReader, observeFsaCashRunSources, ownsFsaCashParticipant,
  withFsaPayrollPredecessor } from "./d2/integration/healthShared/fsaCashAuthority.js";
import { assertMixedMedicareCashContention, mixedMedicareOverlapGuard,
  prepareMixedMedicareOperations } from "./d2/integration/medicareRoutes/execution.js";
import { observeHouseholdPensionSources, ownsHouseholdPension } from "./d2/retirement/benefits/pensionOriginalBinding/household.js";
import { assertHouseholdFixedIncomeOperationOwner, claimsHouseholdFixedIncome, observeHouseholdFixedIncomeSources, ownsHouseholdFixedIncome, type HouseholdFixedIncomeSelection } from "./d2/fixedIncome/household.js";
import { observeSsaNonpaymentSources } from "./d2/integration/ssaMedicare/nonpaymentObservation.js";
import { isRunBoundLifecycleCashOperation, observeLifecycleCashSources, ownsLifecycleCash, ownsRunBoundLifecycleCash } from "./d2/integration/retirementLifecycle/observation.js";
import { ownsIraCloseout, type IraCloseoutSelection } from "./d2/integration/retirementLifecycle/iraCloseout.js";
import { createOutputCapabilityMerger } from "./r3/capabilities.js";
import { createTaxDiagnosticKey, type TaxCapabilityDiagnostic, type TaxOutputCapabilities } from "./tax/contracts.js";
import { fundingPoolConservationProof, guaranteedFundingIncomeProof } from "./r3/commutativity.js";
import type { AccountingTransaction } from "../accounting/index.js";
import { ValidationError, createPerformanceSession, type PerformanceObserver, type PerformanceSession, type ValidationIssue } from "../diagnostics/index.js";
import type {
  ConstraintOutcome,
  LiquidityShortfall,
} from "../funding/index.js";
import {
  calculationTraceId,
  calculationTraceRef,
  mergeTraceRefs,
  type CalculationTraceRef,
} from "../lineage/index.js";
import {
  assertAuthoritativeStateCurrency,
  assertMedicareRouteHistoryRuntimeInactive,
  assertOrdinaryWorkPreservesMedicareArchive,
  admitS4OpeningSources,
  observeAuthoritativeSourceHistory,
  equalAuthoritativeSourceHistory,
  isOwnedHouseholdCallbackParticipant,
  isDomainMechanicsParticipant,
  isMixedMedicareAuthorityParticipant,
  isSsaMedicareAuthorityParticipant,
  isCanonicalTaxParticipant,
  indexHouseholdMedicareFrontier,
  registerMedicareExecutionFork,
  qualifyHouseholdMedicareRunScope,
  cloneAuthoritativeState,
  createIndexedExecutionState,
  createAuthoritativeState,
  materializeExecutionState,
  outstandingExpenseClaimsAmount,
  registerAuthoritativeIdentity,
  validateAuthoritativeState,
  authoritativeCheckpointDelta,
  legacyPaidExpenseReplayCommitments,
  type D2PostedTransactionProof,
  addedHealthEventKeys,
  authoritativeStateChangesSince,
  snapshotAuthoritativeCheckpoint,
  isAuthoritativeCheckpointSnapshot,
  type AuthoritativeState,
} from "../state/index.js";
import { deriveStatements, type Statements } from "../statements/index.js";
import { type Instant, type Period } from "../time/index.js";
import { Money } from "../values/index.js";
import { householdExecutionMetrics } from "./r3/metrics.js";
import {
  assertConsumerDebtContention,
  buildHouseholdScheduledPlan,
  type HouseholdContentionPolicy,
  type HouseholdWorkDescriptor,
} from "./intraperiodScheduler.js";
import {
  prepareVerticalSlice2Period,
  type PreparedVerticalSlice2Period,
} from "./verticalSlice2.js";
import {
  prepareVerticalSlice3Period,
  type PreparedVerticalSlice3Period,
} from "./verticalSlice3.js";
import {
  prepareVerticalSlice4Period,
  type PreparedVerticalSlice4Period,
} from "./verticalSlice4.js";
import {
  assertPrimitiveRuntimeStateConsistent,
  createPrimitiveRuntimeStateStore,
  updatePrimitiveRuntimeStateStore,
  materializePrimitiveRuntimeStateStore,
  type PrimitiveRuntimeStateStore,
} from "./period.js";
import {
  assertRunContext,
  canonicalSerialize,
  createInputFingerprint,
  createRunMetadata,
  type RunContext,
  type RunMetadata,
} from "./run.js";
import type {
  RecurringExpenseStream,
  VerticalSlice2Input,
  VerticalSlice2PeriodResult,
} from "./verticalSlice2.js";
import type {
  VerticalSlice3Input,
  VerticalSlice3PeriodResult,
} from "./verticalSlice3.js";
import type {
  VerticalSlice4ConstraintOutcome,
  VerticalSlice4Input,
  VerticalSlice4LiquidityShortfall,
  VerticalSlice4PeriodResult,
} from "./verticalSlice4.js";

export interface HouseholdProjectionPeriodResult {
  readonly outputCapabilities?: import("./tax/contracts.js").TaxOutputCapabilities;
  readonly period: Period;
  readonly statements: Statements;
  readonly cash: Money;
  readonly investmentValue: Money;
  readonly assets: Money;
  readonly liabilities: Money;
  readonly revolvingDebtBalances?: readonly { readonly liabilityId: string; readonly family: string; readonly balance: Money;
    readonly chargeBalance?: Money }[];
  readonly issuerCardMinimums?: readonly import("./r3/domainOperations.js").IssuerCardMinimumEvidence[];
  readonly netWorth: Money;
  readonly transactions: readonly AccountingTransaction[];
  readonly constraintOutcomes: readonly (
    | ConstraintOutcome
    | VerticalSlice4ConstraintOutcome
  )[];
  readonly liquidityShortfalls: readonly (
    | LiquidityShortfall
    | VerticalSlice4LiquidityShortfall
  )[];
  readonly traceRefs: readonly CalculationTraceRef[];
  readonly cashFlow?: HouseholdCashFlowPeriodSummary;
  readonly investments?: HouseholdInvestmentPeriodSummary;
  readonly liability?: VerticalSlice4PeriodResult;
}

/** Household aggregates are deliberately distinct from standalone slice results. */
export interface HouseholdCashFlowPeriodSummary {
  readonly payrollWithholding?: NonNullable<VerticalSlice2PeriodResult["payrollWithholding"]>;
  readonly recurringIncomeRecognized: Money;
  readonly recurringExpenseRecognized: Money;
  readonly expenseCashSettlement: Money;
  readonly endingCash: Money;
  readonly outstandingExpenseObligations: Money;
  readonly transactions: readonly AccountingTransaction[];
  readonly constraintOutcomes: readonly ConstraintOutcome[];
  readonly liquidityShortfalls: readonly LiquidityShortfall[];
  readonly diagnostics: readonly ValidationIssue[];
  readonly traceRefs: readonly CalculationTraceRef[];
}
export interface HouseholdInvestmentPeriodSummary {
  readonly transactions: readonly AccountingTransaction[];
  readonly investmentValue: Money;
  readonly contributionPrincipal: Money;
  readonly fees: Money;
  readonly unrealizedGain: Money;
  readonly traceRefs: readonly CalculationTraceRef[];
}

/** Inward-facing structural execution contract; application compilers satisfy it without an engine-to-application dependency. */
export interface ExecutableHouseholdProjection {
  readonly nonInvestmentPositionIds?: readonly string[];
  readonly participants?: readonly HouseholdKernelParticipant[];
  readonly executionKernel?: CompiledHouseholdKernel;
  readonly cashFlowInput?: VerticalSlice2Input | undefined;
  readonly investmentInput?: VerticalSlice3Input | undefined;
  readonly liabilityInput?: VerticalSlice4Input | undefined;
  readonly reconciledOpeningState: AuthoritativeState;
  readonly reconciledPrimitiveState: PrimitiveRuntimeStateStore;
  readonly scenarioIdentity: string;
  readonly executionMonths: number;
  readonly contentionPolicy?: HouseholdContentionPolicy | undefined;
  readonly scenarioBindings: unknown;
  readonly standaloneAssets?: readonly { readonly value: Money }[];
}
export interface CompiledHouseholdProjectionRunInput {
  readonly runContext: RunContext;
  readonly compiled: ExecutableHouseholdProjection;
  readonly participants?: readonly HouseholdKernelParticipant[];
}

export { compileHouseholdKernel, applyHouseholdExecutionOverlay } from "./r3/compiledHousehold.js";
export type { CompiledHouseholdKernel, HouseholdExecutionOverlay } from "./r3/compiledHousehold.js";

/** Pure period preparation for future domain participants. No central dispatch changes required. */
export interface HouseholdKernelParticipant {
  readonly portableCodec?: string;
  readonly id: string;
  readonly version: string;
  readonly economicInputs: unknown;
  readonly prepare: (context: RunContext, period: Period, opening: OperationState, work?: readonly HouseholdWorkDescriptor[], tier?: "summary" | "detail") => PreparedOperationParticipant<HouseholdOperationFacts>;
  /** Pure observer of actual executed economics, including summary execution. */
  readonly observe?: (descriptor: HouseholdWorkDescriptor, facts: HouseholdOperationFacts, runtime: Readonly<Record<string, unknown>>,
    observation?: { readonly postingProofs: AuthoritativeState["d2PostedTransactions"]; readonly context: RunContext }) => Readonly<Record<string, unknown>>;
}

/** A benefit participant can delegate annual characterization only to the
 * owned tax participant that receives actual posted benefit economics. */
export function assertBenefitTaxOwner(participants: readonly HouseholdKernelParticipant[]): void {
  if (participants.some(participant => claimsHouseholdFixedIncome(participant) && !ownsHouseholdFixedIncome(participant)))
    throw new ValidationError({ severity: "error", code: "FIXED_INCOME_PARTICIPANT_OWNER_REQUIRED", entityType: "household_projection",
      message: "Selected fixed-income originals require the source-owned participant." });
  const fixedIncome = participants.filter(ownsHouseholdFixedIncome);
  const tax = participants.filter(isCanonicalTaxParticipant);
  if (participants.some(ownsIraCloseout)) {
    const input = tax[0]?.economicInputs as import("./tax/contracts.js").HouseholdTaxInput | undefined;
    if (tax.length !== 1 || !input || participants.filter(ownsIraCloseout).some(participant =>
      (participant.economicInputs as IraCloseoutSelection).householdId !== input.ownerId))
      throw new ValidationError({ severity: "error", code: "IRA_CLOSEOUT_TAX_OWNER_REQUIRED", entityType: "household_projection",
        message: "Selected IRA closeout requires the canonical tax participant for the original household." });
  }
  if (fixedIncome.length > 0) {
    const input = tax[0]?.economicInputs as import("./tax/contracts.js").HouseholdTaxInput | undefined;
    if (tax.length !== 1 || input === undefined || !Array.isArray(input.benefitPeople) || fixedIncome.some(participant =>
      (participant.economicInputs as HouseholdFixedIncomeSelection).events.some(({ binding: { identity } }) =>
        input.ownerId !== identity.householdId || !input.benefitPeople!.some(person => person.personId === identity.personId))))
      throw new ValidationError({ severity: "error", code: "FIXED_INCOME_TAX_OWNER_REQUIRED", entityType: "household_projection",
        message: "Selected fixed-income originals require the canonical tax participant for their household and beneficial owners." });
  }
  const delegated = participants.some(participant => ownsHouseholdPension(participant)
    ? (participant.economicInputs as { readonly canonicalTax?: true }).canonicalTax === true
    : (isSsaMedicareAuthorityParticipant(participant) || isMixedMedicareAuthorityParticipant(participant)) &&
      (participant.economicInputs as { readonly requiresModelSource?: true }).requiresModelSource === true);
  if (!delegated) return;
  if (tax.length !== 1 || !Array.isArray((tax[0]!.economicInputs as { readonly benefitPeople?: unknown }).benefitPeople))
    throw new ValidationError({ severity: "error", code: "BENEFIT_TAX_OWNER_REQUIRED", entityType: "household_projection",
      message: "Selected benefits require the canonical tax participant with effective household recipient facts." });
}

// Only a built-in prepare call inside this execution may use the scheduler's
// opening and release admissions. Standalone prepare calls admit their own history.
interface HouseholdPreparationAttempt {
  readonly hasExternalParticipants: boolean;
  readonly runContext: RunContext;
}
const ownedParticipantInputs = new WeakMap<object, HouseholdPreparationAttempt>();
let mixedExecutionFork: Parameters<Parameters<typeof registerMedicareExecutionFork>[1]>[0];
registerMedicareExecutionFork("household", fork => { mixedExecutionFork = fork; });
export const householdPreparationAttempt = (input: object): HouseholdPreparationAttempt | undefined => ownedParticipantInputs.get(input);
registerConsumerDebtPreparationReader(householdPreparationAttempt);
installFsaCashPreparationReader(householdPreparationAttempt);

interface PreparedExpenseBinding {
  readonly householdId: VerticalSlice2Input["householdId"];
  readonly stream: RecurringExpenseStream;
}
type PreparedExpenseLookup = (descriptor: HouseholdWorkDescriptor) => PreparedExpenseBinding | undefined;
const ownedPreparedExpenses = new WeakMap<object, PreparedExpenseLookup>();
export const householdPreparedExpense = (input: object, descriptor: HouseholdWorkDescriptor): PreparedExpenseBinding | undefined =>
  ownedPreparedExpenses.get(input)?.(descriptor);

let referenceParticipantInputsInstalled = false;
export function registerReferenceParticipantInputs(install: (bind: (input: object, attempt: HouseholdPreparationAttempt,
  expenseFor: PreparedExpenseLookup) => () => void) => void): void {
  if (referenceParticipantInputsInstalled) throw new Error("HOUSEHOLD_REFERENCE_INPUTS_DUPLICATE");
  referenceParticipantInputsInstalled = true;
  install((input, attempt, expenseFor) => {
    ownedParticipantInputs.set(input, attempt);
    ownedPreparedExpenses.set(input, expenseFor);
    return () => { ownedParticipantInputs.delete(input); ownedPreparedExpenses.delete(input); };
  });
}

/** Explicit reusable boundary for repeated deterministic evaluations. */
interface HouseholdKernelRunInput {
  readonly kernel: CompiledHouseholdKernel; readonly overlay?: HouseholdExecutionOverlay;
  readonly runContext: RunContext; readonly participants?: readonly HouseholdKernelParticipant[];
}
export function runHouseholdKernel(request: HouseholdKernelRunInput & { readonly resultTier: "detail" }, observer?: PerformanceObserver): CompiledHouseholdProjectionRunResult;
export function runHouseholdKernel(request: HouseholdKernelRunInput, observer?: PerformanceObserver): HouseholdForecastSummaryResult;
export function runHouseholdKernel(
  request: HouseholdKernelRunInput & { readonly resultTier?: "detail" },
  observer?: PerformanceObserver,
): CompiledHouseholdProjectionRunResult | HouseholdForecastSummaryResult {
  const baseKernel = request.overlay === undefined ? request.kernel : applyHouseholdExecutionOverlay(request.kernel, request.overlay, request.runContext);
  const kernel = request.participants === undefined ? baseKernel : applyHouseholdExecutionOverlay(baseKernel, {
    participants: [...(baseKernel.executable.participants ?? []), ...request.participants],
  }, request.runContext);
  if (request.resultTier !== "detail") return runHouseholdForecastSummary({ kernel, runContext: request.runContext }, observer);
  return runCompiledHouseholdProjection({
    runContext: request.runContext, compiled: { ...kernel.executable, executionKernel: kernel },
  }, observer);
}
export interface CompiledHouseholdProjectionRunResult {
  readonly outputCapabilities?: import("./tax/contracts.js").TaxOutputCapabilities;
  readonly status: "completed" | "incomplete";
  readonly runMetadata: RunMetadata;
  readonly requestedHorizon: Period;
  readonly reachedThrough?: Instant;
  readonly stoppedAt?: Instant;
  readonly state: AuthoritativeState;
  readonly primitiveState: PrimitiveRuntimeStateStore;
  readonly periods: readonly HouseholdProjectionPeriodResult[];
  readonly diagnostics: readonly ValidationIssue[];
  readonly displayInputs: {
    readonly asOf: Instant;
    readonly dataCutoff: Instant;
    readonly generatedForecastFactKind: "model_generated";
  };
}

const display = (context: RunContext) =>
  Object.freeze({
    asOf: context.asOf,
    dataCutoff: context.dataCutoff,
    generatedForecastFactKind: "model_generated" as const,
  });

const mergeEventPreparationIdentities = (
  state: AuthoritativeState,
  prepared: PreparedVerticalSlice2Period,
): AuthoritativeState => {
  const candidate = cloneAuthoritativeState(state);
  restoreOperationRuntime(candidate, operationRuntime(state));
  for (const entry of Object.values(prepared.eventPrimitiveTransition)) {
    if (entry.primitiveId !== "P27" && entry.primitiveId !== "P30") continue;
    const occurrence = entry.state.occurrenceId;
    if (occurrence !== undefined && !candidate.identities.generatedOccurrenceKeys.includes(occurrence))
      registerAuthoritativeIdentity(candidate.identities, "generatedOccurrenceKeys", occurrence);
  }
  return candidate;
};

type InstantExecution = {
  readonly debitDenials: ReadonlyMap<string, string>;
  readonly requiredStatuses: ReadonlyMap<string, string>;
  readonly state: AuthoritativeState;
  readonly primitiveState: PrimitiveRuntimeStateStore;
  readonly cashPeriods: readonly VerticalSlice2PeriodResult[];
  readonly investmentPeriods: readonly HouseholdInvestmentOperationResult[];
  readonly liabilityPeriods: readonly VerticalSlice4PeriodResult[];
  readonly additionalFacts: readonly HouseholdOperationFacts[];
};

/** Internal operation facts only; never a fabricated standalone VS3 result. */
type HouseholdInvestmentOperationResult = {
  readonly transactions: readonly AccountingTransaction[];
  readonly contributionPrincipal: Money;
  readonly fees: Money;
  readonly unrealizedGain: Money;
  readonly traceRefs: readonly CalculationTraceRef[];
};

type PreparedHouseholdPeriod = {
  readonly expenseFor: PreparedExpenseLookup;
  readonly summaryEvidence?: SummaryAccountingEvidence;
  readonly descriptors: readonly HouseholdWorkDescriptor[];
  readonly cash: PreparedVerticalSlice2Period | undefined;
  readonly investments: PreparedVerticalSlice3Period | undefined;
  readonly liabilities: PreparedVerticalSlice4Period | undefined;
  readonly operations: ReturnType<typeof indexPreparedOperations<HouseholdOperationFacts>>;
};

const contentionTrace = (
  policy: HouseholdContentionPolicy,
  at: Instant,
): CalculationTraceRef =>
  calculationTraceRef(
    calculationTraceId(
      `household:contention-policy:${policy.id}:v${policy.version}:${at}`,
    ),
  );

const resourceIds = (
  descriptors: readonly HouseholdWorkDescriptor[],
): readonly string[] =>
  [
    ...new Set(
      descriptors.flatMap((descriptor) =>
        descriptor.resourceAccesses.map((access) => String(access.accountId)),
      ),
    ),
  ].sort();

const hasSharedConsumedResource = (
  left: HouseholdWorkDescriptor,
  right: HouseholdWorkDescriptor,
): boolean =>
  left.domain !== right.domain &&
  left.resourceAccesses.some((access) =>
    right.resourceAccesses.some(
      (other) =>
        access.accountId === other.accountId &&
        (access.mode === "consume" || other.mode === "consume"),
    ),
  );

const edgeExists = (
  edges: readonly { readonly before: string; readonly after: string }[],
  before: string,
  after: string,
): boolean =>
  edges.some((edge) => edge.before === before && edge.after === after);

const reaches = (
  edges: readonly { readonly before: string; readonly after: string }[],
  from: string,
  to: string,
): boolean => {
  const next = new Map<string, string[]>();
  for (const edge of edges)
    next.set(edge.before, [...(next.get(edge.before) ?? []), edge.after]);
  const pending = [...(next.get(from) ?? [])];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current === to) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    pending.push(...(next.get(current) ?? []));
  }
  return false;
};

const policyPrecedes = (
  policy: HouseholdContentionPolicy,
  before: HouseholdWorkDescriptor,
  after: HouseholdWorkDescriptor,
): boolean =>
  before.operationClass !== undefined &&
  after.operationClass !== undefined &&
  reaches(
    policy.rules.map((rule) => ({ before: rule.before, after: rule.after })),
    before.operationClass,
    after.operationClass,
  );

const outcomeSignature = (execution: InstantExecution, opening?: AuthoritativeState, visited?: (nodes: number) => void,
  includesFixedIncome = false): string => {
  const detailedWitnesses = [
    ...execution.additionalFacts,
    ...execution.cashPeriods,
    ...execution.investmentPeriods,
    ...execution.liabilityPeriods,
  ].flatMap(period => period.transactions ?? []).map(transaction => canonicalSerialize({
    id: transaction.id,
    type: transaction.type,
    date: transaction.date,
    legs: transaction.legs,
  }));
  const summaryFacts = includesFixedIncome ? execution.additionalFacts.filter(fact => fact.summary !== undefined) : [
    ...execution.additionalFacts.filter(fact => fact.summary?.cash !== undefined),
    ...execution.additionalFacts.filter(fact => fact.summary?.investment !== undefined),
    ...execution.additionalFacts.filter(fact => fact.summary?.debt !== undefined),
  ];
  const transactions = detailedWitnesses.concat(summaryFacts.flatMap(fact => fact.summary!.evidence.witnesses));
  // Independent Treasury and retirement receipts can commute at one instant.
  // The committed journal is ordered by transaction identity; compare every
  // exact witness while keeping actual funding outcomes and state in the key.
  if (includesFixedIncome) transactions.sort();
  return canonicalSerialize({
    runtime: operationRuntime(execution.state),
    state: opening === undefined ? execution.state : authoritativeStateChangesSince(execution.state, opening,
      (left, right) => left === right || canonicalSerialize(left) === canonicalSerialize(right), visited),
    primitiveState: execution.primitiveState,
    transactions,
    constraints: [...execution.cashPeriods, ...execution.liabilityPeriods, ...execution.additionalFacts]
      .flatMap((period) => period.constraintOutcomes ?? [])
      .map((outcome) => outcome).concat(execution.additionalFacts.flatMap(fact =>
        fact.summary?.cash?.constraintOutcomes ?? fact.summary?.debt?.constraintOutcomes ?? [])),
    shortfalls: [
      ...execution.additionalFacts.flatMap(facts => facts.liquidityShortfalls ?? []),
      ...execution.cashPeriods.flatMap((period) => period.liquidityShortfalls),
      ...execution.liabilityPeriods.flatMap(
        (period) => period.liquidityShortfalls,
      ),
      ...execution.additionalFacts.flatMap<LiquidityShortfall | VerticalSlice4LiquidityShortfall>(fact => fact.summary?.cash?.liquidityShortfalls ?? fact.summary?.debt?.liquidityShortfalls ?? []),
    ] as readonly unknown[],
  });
};

/** The authoritative PR20 execution path: one state/runtime stream and one commit per month. */
const runCompiledHouseholdProjectionInternal = (
  request: CompiledHouseholdProjectionRunInput,
  performance: PerformanceSession,
  periodRetention?: {
    readonly accept: (period: HouseholdProjectionPeriodResult) => void;
    readonly retain: (period: Period) => boolean;
    readonly checkpoint?: (period: Period, state: AuthoritativeState, primitiveState: PrimitiveRuntimeStateStore, metadata: RunMetadata, capabilities: import("./tax/contracts.js").TaxOutputCapabilities | undefined) => void;
    readonly resume?: HouseholdReplayCheckpoint;
    readonly stopAfter?: Instant;
    readonly retainDiagnostics?: (period: Period) => boolean;
    readonly acceptSummary?: (period: HouseholdForecastSummaryPeriod) => void;
  },
  retainClosingState?: (state: AuthoritativeState) => void,
  privateComparison = false,
  retainMedicareRelease?: (verify: () => void) => void,
  retainConsumerDebtRelease?: (verify: () => void) => void,
): CompiledHouseholdProjectionRunResult => {
  const { runContext } = request;
  const tier = periodRetention?.acceptSummary === undefined ? "detail" : "summary";
  const observeBoundDebt = hasBoundConsumerDebt(request.compiled) || hasBoundConsumerDebt({ participants: request.participants ?? [] });
  const requestedParticipants = [...(request.compiled.participants ?? []), ...(request.participants ?? [])];
  const observeBenefits = requestedParticipants.some(participant => ownsLifecycleCash(participant) || ownsHouseholdFixedIncome(participant) || ownsHouseholdPension(participant) || isSsaMedicareAuthorityParticipant(participant) ||
    (participant.economicInputs as { readonly requiresModelSource?: true } | undefined)?.requiresModelSource === true);
  const committedDebtChecks: (() => void)[] = [];
  const observeCommittedDebt = () => recheckDebtObservationPhase(committedDebtChecks);
  const observeExternalHistory = (state: AuthoritativeState) => {
    if (observeBenefits) {
      observeHouseholdPensionSources(requestedParticipants, runContext);
      observeSsaNonpaymentSources(requestedParticipants, runContext);
      observeHouseholdFixedIncomeSources(requestedParticipants, runContext, state);
    }
    withoutDebtObservationCapture(() => observeAuthoritativeSourceHistory(state, runContext));
    observeLifecycleCashSources(requestedParticipants, runContext);
  };
  let observeActiveDebt: (() => void) | undefined;
  if (observeBoundDebt) retainConsumerDebtRelease?.(observeCommittedDebt);
  performance.counters({ summaryOperationsExecuted: 0, detailedPeriodResultsMaterialized: 0,
    detailedObjectsRetainedBySummary: 0, summaryTraceUnionsMaterialized: 0 });
  assertRunContext(runContext);
  const lateMixed = request.participants?.some(isMixedMedicareAuthorityParticipant) === true;
  const source = lateMixed ? { ...request.compiled, participants: [...(request.compiled.participants ?? []), ...request.participants!] }
    : request.compiled;
  if (String(runContext.scenarioId) !== source.scenarioIdentity)
    throw new ValidationError({
      severity: "error", code: "HOUSEHOLD_SCENARIO_MISMATCH",
      message: "Compiled scenario identity must equal the run context scenario.", entityType: "household_projection",
    });
  const reusable = source.executionKernel;
  const kernel = performance.measure("engine.compile_invariants", () => reusable === undefined || reusable.horizon.start !== runContext.simulationStart
    ? compileHouseholdKernel(source, runContext.simulationStart, runContext)
    : applyHouseholdExecutionOverlay(reusable, source, runContext));
  const compiled = kernel.executable;
  const participants = [...(compiled.participants ?? []), ...(lateMixed ? [] : request.participants ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  assertBenefitTaxOwner(participants);
  const hasNativeBenefitWork = participants.some(participant => ownsHouseholdPension(participant) || isSsaMedicareAuthorityParticipant(participant) ||
    ownsHouseholdFixedIncome(participant) || ownsLifecycleCash(participant));
  const mixedMode = participants.some(isMixedMedicareAuthorityParticipant);
  const externalParticipants = new Set(participants.filter(participant => !isOwnedHouseholdCallbackParticipant(participant) &&
    (!mixedMode || !isDomainMechanicsParticipant(participant))));
  const preparationAttempt = Object.freeze({ hasExternalParticipants: externalParticipants.size > 0, runContext });
  const participantIds = new Set(participants.map(participant => participant.id));
  const countParticipantWork = (counts: Readonly<Record<string, number>>) => performance.counters(counts);
  const { dispatch, validateDueBinding, hasInvalidBinding, verifyCommitted: verifyCommittedPremiums } = planPremiumGuardDispatch(participants,
    compiled.cashFlowInput?.expenses ?? [], compiled.cashFlowInput?.householdId, countParticipantWork,
    externalParticipants.size === 0 && participantIds.size === participants.length);
  const observers = dispatch.filter(entry => !("id" in entry) || (entry.observe !== undefined && !hasInvalidBinding(entry)));
  if (String(runContext.scenarioId) !== compiled.scenarioIdentity)
    throw new ValidationError({
      severity: "error",
      code: "HOUSEHOLD_SCENARIO_MISMATCH",
      message:
        "Compiled scenario identity must equal the run context scenario.",
      entityType: "household_projection",
    });
  const periods = kernel.horizon.periods;
  if (
    periods.length === 0 ||
    periods[periods.length - 1]!.end !== runContext.simulationEnd
  )
    throw new ValidationError({
      severity: "error",
      code: "HOUSEHOLD_HORIZON_MISMATCH",
      message: "Compiled months must exactly cover the requested horizon.",
      entityType: "household_projection",
    });
  assertAuthoritativeStateCurrency(
    compiled.reconciledOpeningState,
    runContext.baseCurrency,
  );
  admitS4OpeningSources(compiled.reconciledOpeningState, runContext);
  if (periodRetention?.resume !== undefined)
    admitS4OpeningSources(periodRetention.resume.state, runContext);
  const checkpoint = periodRetention?.resume;
  if (externalParticipants.size < participants.length) {
    observeAuthoritativeSourceHistory(compiled.reconciledOpeningState, runContext);
    if (!mixedMode && checkpoint !== undefined) observeAuthoritativeSourceHistory(checkpoint.state, runContext);
  }
  let state = compiled.reconciledOpeningState.medicareRouteMonths === undefined
    ? createIndexedExecutionState(cloneAuthoritativeState(compiled.reconciledOpeningState), counts => performance.counters(counts))
    : cloneAuthoritativeState(compiled.reconciledOpeningState);
  const medicare = indexHouseholdMedicareFrontier(runContext, state, participants, compiled.cashFlowInput?.householdId);
  const medicareOverlap = medicare && mixedMedicareOverlapGuard(medicare, runContext, compiled, participants, state);
  medicare?.observeOpening();
  if (medicareOverlap) retainMedicareRelease?.(medicareOverlap.verifyWages);
  const materializeClosingState = (): AuthoritativeState => {
    if (privateComparison) return state;
    if (retainClosingState === undefined) return materializeExecutionState(state);
    const closing = cloneAuthoritativeState(state);
    retainClosingState(closing);
    return materializeExecutionState(closing);
  };
  let primitiveState = createPrimitiveRuntimeStateStore(
    compiled.reconciledPrimitiveState,
  );
  assertPrimitiveRuntimeStateConsistent(primitiveState, state);
  const requestedHorizon = Object.freeze({
    start: runContext.simulationStart,
    end: runContext.simulationEnd,
  });
  const hasFsaCash = participants.some(ownsFsaCashParticipant);
  const preparePeriod = (
    period: Period,
    opening: AuthoritativeState,
    openingPrimitiveState: PrimitiveRuntimeStateStore,
  ): PreparedHouseholdPeriod => {
    for (const participant of participants) assertFsaCashFactoryIdentity(participant);
    const sink = tier === "summary" ? new SummaryOperationSink(runContext.baseCurrency) : undefined;
    const cash =
      compiled.cashFlowInput === undefined
        ? undefined
        : prepareVerticalSlice2Period(
            runContext,
            compiled.cashFlowInput,
            period,
            opening,
            openingPrimitiveState,
            sink,
          );
    // VS2 preparation may establish event eligibility/runtime state; VS3 must receive the
    // complete investment input and the resulting current candidate state.
    const investmentOpening = cash?.state ?? opening;
    const investmentPrimitiveOpening =
      cash?.primitiveState ?? openingPrimitiveState;
    const investments =
      compiled.investmentInput === undefined
        ? undefined
        : prepareVerticalSlice3Period(
            runContext,
            compiled.investmentInput,
            period,
            investmentOpening,
            investmentPrimitiveOpening,
            sink,
          );
    const liabilities =
      compiled.liabilityInput === undefined ||
      compiled.liabilityInput.loans.length === 0
        ? undefined
        : prepareVerticalSlice4Period(
            runContext,
            compiled.liabilityInput,
            period,
            investmentOpening,
            investmentPrimitiveOpening,
            sink,
          );
    const periodContext = Object.freeze({ ...runContext, simulationStart: period.start, simulationEnd: period.end });
    const builtins = householdDomainParticipants({ cash, investments, liabilities }, compiled, periodContext, kernel, tier);
    medicareOverlap?.checkExpenses(cash?.occurrences ?? []);
    medicareOverlap?.verifyWages(period);
    const mixed = medicare && prepareMixedMedicareOperations(medicare, runContext, period, tier,
      participants.some(participant => isMixedMedicareAuthorityParticipant(participant) && (participant.economicInputs as { requiresModelSource?: true }).requiresModelSource === true));
    // Resolve exact built-in descriptor objects against the same post-overlay
    // occurrence input used by both VS2 execution tiers. Build once on demand.
    let expensesByDescriptor: Map<HouseholdWorkDescriptor, PreparedExpenseBinding | undefined> | undefined;
    const expenseFor: PreparedExpenseLookup = descriptor => {
      if (expensesByDescriptor === undefined) {
        expensesByDescriptor = new Map();
        for (const occurrence of cash?.occurrences ?? []) {
          const work = occurrence.descriptor;
          if (work.operationClass !== "cash_expense_settlement") continue;
          const input = kernel.cash?.occurrenceInput(occurrence.streamId);
          const stream = input?.expenses[0];
          expensesByDescriptor.set(work, !expensesByDescriptor.has(work) && input?.expenses.length === 1 &&
            stream?.id === occurrence.streamId ? Object.freeze({ householdId: input.householdId, stream }) : undefined);
        }
      }
      return expensesByDescriptor.get(descriptor);
    };
    const ordinaryDispatch = builtins.some(item => participantIds.has(item.id)) ? participants : dispatch;
    const preparationDispatch = hasNativeBenefitWork ? [...ordinaryDispatch.filter(entry => !("id" in entry) || !isCanonicalTaxParticipant(entry)),
      ...ordinaryDispatch.filter(entry => "id" in entry && isCanonicalTaxParticipant(entry))] : ordinaryDispatch;
    const additional: PreparedOperationParticipant<HouseholdOperationFacts>[] = [];
    for (const participant of preparationDispatch) {
      if (!("id" in participant)) {
        additional.push(...participant.prepare(periodContext, period, investmentOpening));
        continue;
      }
      if (isMixedMedicareAuthorityParticipant(participant)) continue;
      if (hasInvalidBinding(participant)) {
        validateDueBinding(participant, period);
        additional.push({ id: participant.id, operations: [] });
        continue;
      }
      const external = externalParticipants.has(participant);
      if (external) {
        observeExternalHistory(investmentOpening);
        observeCommittedDebt();
        observeActiveDebt?.();
      }
      const participantOpening: OperationState = {
        state: cloneAuthoritativeState(investmentOpening),
        primitiveState: createPrimitiveRuntimeStateStore(investmentPrimitiveOpening),
        runtime: operationRuntime(opening),
      };
      if (!external) {
        ownedParticipantInputs.set(participantOpening, preparationAttempt);
        ownedPreparedExpenses.set(participantOpening, expenseFor);
      }
      let prepared: ReturnType<HouseholdKernelParticipant["prepare"]>;
      try {
        const work = [...builtins, ...(mixed === undefined ? [] : [mixed])].flatMap(item => item.operations.map(operation => operation.descriptor));
        if (hasNativeBenefitWork && isCanonicalTaxParticipant(participant)) work.push(...additional.flatMap(item => item.operations.map(operation => operation.descriptor).filter(descriptor =>
          descriptor.operationClass === "pension:payment" || descriptor.operationClass === "cash_flow:ssa_medicare" ||
          descriptor.operationClass === "fixed_income:occurrence" || descriptor.operationClass === "retirement:ordinary_distribution" ||
          isRunBoundLifecycleCashOperation(descriptor.operationClass))));
        const prepare = () => participant.prepare(ownsRunBoundLifecycleCash(participant) ? runContext : periodContext, period, participantOpening, work, tier);
        prepared = external ? withoutDebtObservationCapture(prepare) : prepare();
      } finally {
        ownedParticipantInputs.delete(participantOpening);
        ownedPreparedExpenses.delete(participantOpening);
      }
      if (external && (observeBoundDebt || observeBenefits)) {
        observeActiveDebt?.();
        observeCommittedDebt();
        observeExternalHistory(investmentOpening);
      }
      if (prepared.id !== participant.id)
        throw new ValidationError({ severity: "error", code: "HOUSEHOLD_PARTICIPANT_MISMATCH",
          message: "Prepared participant identity must match its registration.", entityType: "household_projection" });
      assertHouseholdFixedIncomeOperationOwner(participant, prepared);
      additional.push({ id: prepared.id, operations: prepared.operations.map(operation => ({
        ...operation,
        execute: (opening: OperationState, statuses: Map<string, string>) => {
          if (external) {
            observeExternalHistory(opening.state);
            observeCommittedDebt();
            observeActiveDebt?.();
          }
          const execute = () => operation.execute({
            state: cloneAuthoritativeState(opening.state),
            primitiveState: createPrimitiveRuntimeStateStore(opening.primitiveState),
            runtime: opening.runtime,
          }, statuses);
          const result = external ? withoutDebtObservationCapture(execute) : execute();
          if (external) observeActiveDebt?.();
          if (external && observeBenefits) observeExternalHistory(result.state);
          assertIssuerCardMinimumOwner(participant, result.facts);
          return result;
        },
      })) });
    }
    const orderedBuiltins = hasFsaCash ? builtins.map(participant => participant.id !== "cash_flow" ? participant : ({ ...participant, operations: participant.operations.map(operation => {
      const descriptor = withFsaPayrollPredecessor(operation.descriptor);
      return descriptor === operation.descriptor ? operation : { ...operation, descriptor };
    }) })) : builtins;
    const trusted = [...orderedBuiltins, ...additional];
    const writable = medicare === undefined ? trusted : trusted.map(participant => ({ ...participant,
      operations: participant.operations.map(operation => ({ ...operation,
        execute: (opening: OperationState, statuses: Map<string, string>) => {
          const fork = mixedExecutionFork(medicare, runContext, opening.state, period.start);
          try {
            const result = operation.execute({ ...opening, state: fork.state }, statuses);
            assertOrdinaryWorkPreservesMedicareArchive(opening.state, result.state);
            return result;
          } finally {
            fork.revoke();
          }
        },
      })),
    }));
    const operations = indexPreparedOperations(mixed === undefined ? writable : [...writable, mixed]);
    if (mixed !== undefined) assertMixedMedicareCashContention(operations.descriptors);
    return Object.freeze({ cash, investments, liabilities, operations, descriptors: operations.descriptors, expenseFor,
      ...(sink === undefined ? {} : { summaryEvidence: sink.snapshot() }) });
  };
  // The executable inputs and the prepared descriptors are fingerprinted as
  // part of the run. Preparation is state-sensitive, so it belongs inside the
  // period transaction and must never fail before rollback is established.
  let runDescriptors: readonly HouseholdWorkDescriptor[] = [];
  const firstDebtObservations = observeBoundDebt ? createDebtPeriodObservations() : undefined;
  let firstPrepared: PreparedHouseholdPeriod | undefined;
  let firstPreparationError: ValidationError | undefined;
  try {
    observeActiveDebt = firstDebtObservations?.recheck;
    if (periods[0] !== undefined) {
      const prepare = () => performance.measure("engine.prepare", () => preparePeriod(periods[0]!, state, primitiveState));
      firstPrepared = firstDebtObservations === undefined ? prepare() : firstDebtObservations.capture(prepare);
    }
    runDescriptors = firstPrepared?.descriptors ?? [];
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    if (medicare || observeBoundDebt) firstPreparationError = error;
  } finally {
    observeActiveDebt = undefined;
  }
  const canonicalInputs = kernel.canonicalInputs;
  const fingerprint = performance.measure("engine.fingerprint", () => createInputFingerprint({
    runContext,
    openingState: state,
    primitiveState,
    model: canonicalInputs,
    executionPlan: {
      months: compiled.executionMonths,
      descriptors: canonicalDescriptorOrder(runDescriptors),
      contentionPolicy: compiled.contentionPolicy,
      ...(participants.length === 0 ? {} : { participants: participants.map(({ id, version, economicInputs }) => ({ id, version, economicInputs })) }),
      ...(medicare?.inheritedScopeReferences.length ? { inheritedMedicareScopes: medicare.inheritedScopeReferences } : {}),
    },
  }));
  const runMetadata = createRunMetadata(runContext, fingerprint);
  if (periodRetention?.resume !== undefined) {
    if (firstDebtObservations && firstPreparationError) throw firstPreparationError;
    if (firstDebtObservations) committedDebtChecks.push(firstDebtObservations.recheck);
    if (periodRetention.resume.fingerprint !== runMetadata.inputFingerprint)
      throw new ValidationError({ severity: "error", code: "HOUSEHOLD_REPLAY_BASIS_MISMATCH",
        message: "Replay checkpoint belongs to a different immutable forecast basis.", entityType: "household_projection" });
    state = cloneAuthoritativeState(periodRetention.resume.state);
    medicare?.resumePrefix(state, periodRetention.resume.at);
    restoreOperationRuntime(state, periodRetention.resume.runtime);
    primitiveState = createPrimitiveRuntimeStateStore(periodRetention.resume.primitiveState);
    // The opening-period preparation is fingerprint input, not reusable work
    // for the state at an intermediate checkpoint.
    firstPrepared = undefined;
  }
  const committed: HouseholdProjectionPeriodResult[] = [];
  let reachedThrough: Instant | undefined = medicare === undefined ? undefined : periodRetention?.resume?.at;
  const diagnostics: ValidationIssue[] = [];
  let outputCapabilities = periodRetention?.resume?.outputCapabilities;
  const mergeOutputCapabilities = createOutputCapabilityMerger(performance);
  for (const period of periods.filter(period =>
    (periodRetention?.resume === undefined || period.start >= periodRetention.resume.at) &&
    (periodRetention?.stopAfter === undefined || period.end <= periodRetention.stopAfter)))
    try {
      if (period === periods[0] && firstPreparationError) throw firstPreparationError;
      const observations = period === periods[0] ? firstDebtObservations : observeBoundDebt ? createDebtPeriodObservations() : undefined;
      observeActiveDebt = observations?.recheck;
      performance.counters({ householdPeriodsExecuted: 1 });
      // Domain operations return candidates; keep the previous committed authority for rollback.
      // Extension participants may call canonical atomic writers directly.
      // Isolate their entire period so a later failure cannot publish staged
      // posting proofs, receipts, identities or economic effects to `state`.
      let candidateState = performance.measure("engine.period_fork", () => participants.length === 0 ? state : cloneAuthoritativeState(state));
      if (participants.length !== 0) restoreOperationRuntime(candidateState, operationRuntime(state));
      let candidatePrimitiveState = primitiveState;
      let liability: VerticalSlice4PeriodResult | undefined;
      const cashPeriods: VerticalSlice2PeriodResult[] = [];
      const investmentPeriods: HouseholdInvestmentOperationResult[] = [];
      const liabilityPeriods: VerticalSlice4PeriodResult[] = [];
      const prepare = () => performance.measure("engine.prepare", () => preparePeriod(period, candidateState, candidatePrimitiveState));
      const prepared = period === periods[0] && firstPrepared !== undefined ? firstPrepared
        : observations === undefined ? prepare() : observations.capture(prepare);
      const descriptors = prepared.descriptors;
      if (
        compiled.liabilityInput?.loans.some(
          (loan) => loan.paymentSchedule === undefined,
        )
      )
        throw new ValidationError({
          severity: "error",
          code: "HOUSEHOLD_INPUT_INVALID",
          message: "Every liability loan must provide a payment schedule.",
          entityType: "household_projection",
        });
      if (
        descriptors.some(
          (item) =>
            item.sequencingInstant < period.start ||
            item.sequencingInstant >= period.end,
        )
      )
        throw new ValidationError({
          severity: "error",
          code: "HOUSEHOLD_WORK_OUTSIDE_PERIOD",
          message:
            "Household work must be sequenced inside its canonical period.",
          entityType: "household_projection",
          relatedIds: descriptors
            .filter(
              (item) =>
                item.sequencingInstant < period.start ||
                item.sequencingInstant >= period.end,
            )
            .map((item) => item.id),
        });
      const scheduled = performance.measure("engine.schedule_contention", () => buildHouseholdScheduledPlan(
        descriptors,
        compiled.contentionPolicy,
      ));
      if (scheduled.status === "invalid_model")
        throw new ValidationError(scheduled.diagnostics);
      const originalObservations = new Map<string, string>();
      const compareOriginals = observations?.compare ??
        (<T>(execute: () => T) => withFixedLoanOriginalObservations(originalObservations, execute));
      const executeAt = (
        at: Instant,
        order: readonly HouseholdWorkDescriptor[],
        opening: AuthoritativeState,
        openingPrimitiveState: PrimitiveRuntimeStateStore,
        prefix?: InstantExecution,
        speculativeLoans?: ReadonlySet<string>,
      ): InstantExecution => {
        let nextState = opening;
        let nextPrimitiveState = openingPrimitiveState;
        const cashResults: VerticalSlice2PeriodResult[] = [...(prefix?.cashPeriods ?? [])];
        const investmentResults: HouseholdInvestmentOperationResult[] = [...(prefix?.investmentPeriods ?? [])];
        const liabilityResults: VerticalSlice4PeriodResult[] = [...(prefix?.liabilityPeriods ?? [])];
        const additionalFacts: HouseholdOperationFacts[] = [...(prefix?.additionalFacts ?? [])];
        const requiredStatuses = new Map<string, string>(prefix?.requiredStatuses);
        const debitDenials = new Map(prefix?.debitDenials);
        for (const descriptor of order) {
          if (debitDenials.size > 0 && [...debitDenials.keys()].some(id => explicitReaches(id, descriptor.id))) continue;
          const opening = { state: observers.length > 0 ? cloneAuthoritativeState(nextState) : nextState,
            primitiveState: nextPrimitiveState, runtime: operationRuntime(nextState) };
          let result;
          try {
            result = compareOriginals(
              () => prepared.operations.execute(descriptor, opening, requiredStatuses));
          } catch (error) {
            const denial = speculativeLoans?.has(descriptor.id) ? fixedLoanDebitDenial(error) : undefined;
            if (denial === undefined) throw error;
            debitDenials.set(descriptor.id, denial);
            continue;
          }
          performance.counters({ [`participant.${descriptor.domain}.operations`]: 1 });
          if (medicare === undefined) assertMedicareRouteHistoryRuntimeInactive(result.state);
          nextState = result.state; nextPrimitiveState = result.primitiveState;
          if (result.facts.instrumentation !== undefined) performance.counters(result.facts.instrumentation);
          let runtime = medicare === undefined ? operationRuntime(nextState) : result.runtime ?? opening.runtime;
          let electedRows: ReturnType<typeof qualifyPremiumGuardPayrollRows> | undefined;
          for (const participant of observers) {
            if (!("id" in participant)) {
              electedRows ??= qualifyPremiumGuardPayrollRows(result.facts,
                { postingProofs: nextState.d2PostedTransactions, context: runContext }, countParticipantWork);
              participant.observe(electedRows);
              continue;
            }
            if (participant.observe === undefined) continue;
            performance.counters({ [`participant.${participant.id}.observations`]: 1 });
            const external = externalParticipants.has(participant);
            if (external) {
              observeExternalHistory(nextState);
              observeCommittedDebt();
              observeActiveDebt?.();
            }
            const observation = { postingProofs: nextState.d2PostedTransactions, context: runContext };
            if (!external) {
              ownedParticipantInputs.set(observation, preparationAttempt);
              ownedPreparedExpenses.set(observation, prepared.expenseFor);
            }
            try {
              const observe = () => participant.observe!(descriptor, result.facts, runtime, observation);
              runtime = external ? withoutDebtObservationCapture(observe) : observe();
            } finally {
              ownedParticipantInputs.delete(observation);
              ownedPreparedExpenses.delete(observation);
            }
            if (external && observeBenefits) observeExternalHistory(nextState);
            if (external) observeActiveDebt?.();
          }
          restoreOperationRuntime(nextState, runtime);
          if (tier === "summary") performance.counters({ summaryOperationsExecuted: 1 });
          else performance.counters({ detailedPeriodResultsMaterialized: (result.facts.cash === undefined ? 0 : 1) + (result.facts.liability === undefined ? 0 : 1) });
          if (result.facts.cash !== undefined) cashResults.push(result.facts.cash);
          if (result.facts.investment !== undefined) investmentResults.push(result.facts.investment);
          if (result.facts.liability !== undefined) liabilityResults.push(result.facts.liability);
          if (result.facts.transactions !== undefined || result.facts.constraintOutcomes !== undefined ||
              result.facts.liquidityShortfalls !== undefined || result.facts.diagnostics !== undefined ||
              result.facts.traceRefs !== undefined || result.facts.summary !== undefined || result.facts.outputCapabilities !== undefined ||
              result.facts.issuerCardMinimum !== undefined) additionalFacts.push(result.facts);
        }
        return Object.freeze({ state: nextState, primitiveState: nextPrimitiveState, requiredStatuses, debitDenials,
          cashPeriods: Object.freeze(cashResults), investmentPeriods: Object.freeze(investmentResults),
          liabilityPeriods: Object.freeze(liabilityResults), additionalFacts: Object.freeze(additionalFacts) });
      };
      const instantGroups = performance.measure("engine.schedule_contention", () => indexSequencingInstants(scheduled.value.descriptors));
      const explicitEdges = scheduled.value.dependencies.map(({ before, after }) => ({ before, after }));
      const explicitReaches = indexReachability(explicitEdges);
      const additionalFacts: HouseholdOperationFacts[] = [];
      if (tier === "summary") {
        additionalFacts.push({ summary: { evidence: prepared.summaryEvidence! } });
      }
      const periodTraceRefs: CalculationTraceRef[] = tier === "summary" ? [] : performance.measure("engine.trace_result", () => [
        ...(prepared.cash?.traceRefs ?? []),
        ...(prepared.investments?.traceRefs ?? []),
        ...(prepared.liabilities?.traceRefs ?? []),
      ]);
      let eventRuntimeCommitted = prepared.cash === undefined;
      for (const { at, descriptors: sameInstant } of instantGroups) {
        assertConsumerDebtContention(sameInstant, explicitReaches);
        if (
          !eventRuntimeCommitted &&
          at >= prepared.cash!.primitiveStateFrontier
        ) {
          candidatePrimitiveState = updatePrimitiveRuntimeStateStore(candidatePrimitiveState, prepared.cash!.eventPrimitiveTransition);
          candidateState = mergeEventPreparationIdentities(candidateState, prepared.cash!);
          eventRuntimeCommitted = true;
        }
        const instantById = new Map(sameInstant.map(item => [item.id, item]));
        const contenders = sameInstant.filter((item) =>
          sameInstant.some(
            (other) =>
              item.id !== other.id &&
              hasSharedConsumedResource(item, other) &&
              !explicitReaches(item.id, other.id) &&
              !explicitReaches(other.id, item.id),
          ),
        );
        const component = (
          seed: HouseholdWorkDescriptor,
        ): readonly HouseholdWorkDescriptor[] => {
          const members = new Set([seed.id]);
          let changed = true;
          while (changed) {
            changed = false;
            for (const item of contenders)
              if (
                !members.has(item.id) &&
                [...members].some((id) =>
                  hasSharedConsumedResource(
                    item,
                    instantById.get(id)!,
                  ),
                )
              ) {
                members.add(item.id);
                changed = true;
              }
          }
          return Object.freeze(
            sameInstant.filter((item) => members.has(item.id)),
          );
        };
        const components: HouseholdWorkDescriptor[][] = [];
        const assigned = new Set<string>();
        for (const contender of contenders)
          if (!assigned.has(contender.id)) {
            const group = component(contender);
            group.forEach((item) => assigned.add(item.id));
            components.push([...group]);
          }
        const resolvedEdges = [...explicitEdges];
        for (const group of components) {
          const groupEdges = resolvedEdges.filter(
            (edge) =>
              group.some((item) => item.id === edge.before) &&
              group.some((item) => item.id === edge.after),
          );
          const groupIds = new Set(group.map(item => item.id));
          const includesFixedIncome = group.some(item => item.operationClass === "fixed_income:occurrence");
          const sourced = new Set(prepared.liabilities?.operations.filter(operation =>
            operation.loan.originalSource !== undefined && groupIds.has(operation.descriptor.id)).map(operation => operation.descriptor.id));
          const contracts = group.map(item => prepared.operations.commutativity(item,
            { state: candidateState, primitiveState: candidatePrimitiveState }));
          if (sourced.size === 0 && fundingPoolConservationProof(contracts)) {
            performance.counters({ contentionAnalyticalFundingPoolConservation: 1 });
            continue;
          }
          if (sourced.size === 0 && guaranteedFundingIncomeProof(contracts)) {
            performance.counters({ contentionAnalyticalGuaranteedFirstSource: 1 });
            continue;
          }
          const remainder = sameInstant.filter(item => !groupIds.has(item.id))
            .sort((left, right) => left.id.localeCompare(right.id));
          const compare = (edges: readonly { readonly before: string; readonly after: string }[]) => {
            const counters = createReachableStateCounters();
            // Legacy extension callbacks can replace the indexed representation.
            // Keep one complete comparison encoding for all their branches.
            const signature = (execution: InstantExecution) => {
              const outcome = outcomeSignature(execution, participants.length === 0 ? candidateState : undefined,
                nodes => performance.counters({ contentionStateIndexNodesVisited: nodes }), includesFixedIncome);
              return execution.debitDenials.size === 0 ? outcome : canonicalSerialize({ denials: [...execution.debitDenials].sort(), outcome });
            };
            try {
              return compareReachableStates({ items: group, edges,
                opening: executeAt(at, [], candidateState, candidatePrimitiveState),
                advance: (prefix, item) => {
                  const candidate = cloneAuthoritativeState(prefix.state);
                  restoreOperationRuntime(candidate, operationRuntime(prefix.state));
                  return executeAt(at, [item], candidate, prefix.primitiveState, prefix, sourced);
                },
                equivalenceKey: prefix => canonicalSerialize({
                  outcome: signature(prefix), statuses: [...prefix.requiredStatuses].sort(([a], [b]) => a.localeCompare(b)),
                }),
                terminalSignature: prefix => signature(executeAt(at, remainder, prefix.state, prefix.primitiveState, prefix, sourced)),
                counters,
              });
            } finally {
              performance.counters({ contentionFallbackInvocations: counters.fallbackInvocations,
                contentionDistinctStates: counters.distinctStates, contentionMergedPrefixes: counters.mergedPrefixes,
                contentionTerminalOutcomes: counters.terminalOutcomes });
              performance.counters({ contentionMaximumAmbiguousComponentSize: counters.maximumComponentSize }, "max");
            }
          };
          const alternatives = performance.measure("engine.schedule_contention", () =>
            compare(groupEdges));
          if (alternatives.differs) {
            const policy = scheduled.value.policy;
            const policyEdges =
              policy === undefined
                ? []
                : group.flatMap((before) =>
                    group
                      .filter(
                        (after) =>
                          before.id !== after.id &&
                          policyPrecedes(policy, before, after),
                      )
                      .map((after) => ({ before: before.id, after: after.id })),
                  );
            // An empty or already implied policy cannot alter the reachable
            // outcomes. The first comparison drained every distinct branch.
            const constrained = includesFixedIncome && externalParticipants.size === 0 &&
              policyEdges.every(edge => edgeExists(groupEdges, edge.before, edge.after)) ? alternatives
              : performance.measure("engine.schedule_contention", () => compare([...groupEdges, ...policyEdges]));
            if (constrained.first === undefined)
              throw new ValidationError({
                severity: "error",
                code: "HOUSEHOLD_CONTENTION_POLICY_CYCLE",
                message: `Policy ${policy?.id ?? "none"}/v${policy?.version ?? "n/a"} creates a cycle at ${at} for contenders ${group
                  .map((item) => item.id)
                  .sort()
                  .join(",")}.`,
                entityType: "household_projection",
                relatedIds: [
                  ...group.map((item) => item.id),
                  ...(policy === undefined ? [] : [policy.id]),
                ],
              });
            if (
              policy === undefined ||
              constrained.differs
            ) {
              const policyText =
                policy === undefined
                  ? "none"
                  : `${policy.id}/v${policy.version}`;
              throw new ValidationError({
                severity: "error",
                code: "HOUSEHOLD_CONTENTION_UNRESOLVED",
                message: `Material household contention at ${at}; policy=${policyText}; contenders=${group
                  .map((item) => item.id)
                  .sort()
                  .join(",")}; resources=${resourceIds(group).join(",")}`,
                entityType: "household_projection",
                relatedIds: [
                  ...group.map((item) => item.id),
                  ...resourceIds(group),
                  ...(policy === undefined ? [] : [policy.id]),
                ],
              });
            }
            for (const edge of policyEdges)
              if (!edgeExists(resolvedEdges, edge.before, edge.after))
                resolvedEdges.push({ ...edge });
            if (tier === "detail") periodTraceRefs.push(contentionTrace(policy!, at));
            const chosen = constrained.first!;
            for (let index = 0; index < chosen.length - 1; index += 1)
              resolvedEdges.push({
                before: chosen[index]!.id,
                after: chosen[index + 1]!.id,
              });
          }
        }
        const finalOrder = performance.measure("engine.schedule_contention", () => firstDependencyOrder(
          sameInstant, resolvedEdges,
        ));
        if (finalOrder === undefined)
          throw new ValidationError({
            severity: "error",
            code: "HOUSEHOLD_WORK_CYCLE",
            message: `No dependency-valid ordering exists at ${at}.`,
            entityType: "household_projection",
            relatedIds: sameInstant.map((item) => item.id),
          });
        const executed = performance.measure("engine.execute", () => {
          const dispatch = () => executeAt(at, finalOrder, candidateState, candidatePrimitiveState);
          return observations === undefined ? dispatch() : observations.capture(dispatch);
        });
        candidateState = executed.state;
        candidatePrimitiveState = executed.primitiveState;
        cashPeriods.push(...executed.cashPeriods);
        investmentPeriods.push(...executed.investmentPeriods);
        liabilityPeriods.push(...executed.liabilityPeriods);
        additionalFacts.push(...executed.additionalFacts);
        liability = liabilityPeriods[liabilityPeriods.length - 1];
      }
      if (!eventRuntimeCommitted) {
        candidatePrimitiveState = updatePrimitiveRuntimeStateStore(candidatePrimitiveState, prepared.cash!.eventPrimitiveTransition);
        candidateState = mergeEventPreparationIdentities(candidateState, prepared.cash!);
      }
      if (tier === "summary") {
        performance.measure("engine.validate_commit", () => {
          validateAuthoritativeState(candidateState);
          assertAuthoritativeStateCurrency(candidateState, runContext.baseCurrency);
          assertPrimitiveRuntimeStateConsistent(candidatePrimitiveState, candidateState);
        });
        const currentSummary = performance.measure("engine.statements_metrics", () =>
          createHouseholdSummaryPeriod(period, state, candidateState, additionalFacts, kernel, runContext.baseCurrency, performance, mergeOutputCapabilities));
        const periodCapabilities = performance.measure("engine.capabilities", () => mergeOutputCapabilities([outputCapabilities, currentSummary.outputCapabilities]));
        const summary = Object.freeze({ ...currentSummary, ...(periodCapabilities === undefined ? {} : { outputCapabilities: periodCapabilities }) });
        medicareOverlap?.verifyWages(period);
        observations?.recheck();
        verifyCommittedPremiums(candidateState, period);
        observeFsaCashRunSources(participants, runContext, period, candidateState);
        medicare?.advance(state, candidateState, period);
        outputCapabilities = periodCapabilities;
        diagnostics.push(...(prepared.cash?.diagnostics ?? []), ...additionalFacts.flatMap(fact => [
          ...(fact.summary?.cash?.diagnostics ?? []), ...(fact.summary?.debt?.diagnostics ?? []), ...(fact.diagnostics ?? []),
        ]));
        state = candidateState; primitiveState = candidatePrimitiveState; reachedThrough = period.end;
        if (observations) committedDebtChecks.push(observations.recheck);
        performance.measure("engine.checkpoint", () => periodRetention?.checkpoint?.(period, state, primitiveState, runMetadata, outputCapabilities));
        periodRetention?.acceptSummary?.(summary);
        continue;
      }
      performance.measure("engine.trace_result", () => {
      if (liabilityPeriods.length > 0) {
        const zero = Money.zero(runContext.baseCurrency);
        const rawLiabilities = liabilityPeriods.flatMap(
          (item) => item.liabilities,
        );
        const lastIndexByLoan = new Map<string, number>();
        const scheduledPrincipalByLoan = new Map<string, Money>();
        rawLiabilities.forEach((item, index) => {
          lastIndexByLoan.set(item.loanId, index);
          scheduledPrincipalByLoan.set(item.loanId,
            (scheduledPrincipalByLoan.get(item.loanId) ?? zero).plus(item.scheduledPrincipalPaid));
        });
        const consolidatedLiabilities = rawLiabilities.map((item, index) => {
          const lastForLoan = lastIndexByLoan.get(item.loanId) === index;
          if (!lastForLoan || compiled.liabilityInput === undefined)
            return item;
          const loan = kernel.liabilities?.loan(item.loanId) ?? realizedMortgageLoans(candidateState).find(loan => loan.id === item.loanId);
          if (loan === undefined) return item;
          const opening =
            state.liabilities[loan.principalLiabilityId]?.balance ?? zero;
          const closing =
            candidateState.liabilities[loan.principalLiabilityId]?.balance ??
            zero;
          const extraPaid = opening
            .minus(closing)
            .minus(additionalFacts.flatMap(fact => fact.debtReplacements ?? []).filter(replacement => replacement.oldLoanId === item.loanId).reduce((sum, replacement) => sum.plus(replacement.amount), zero))
            .minus(
              scheduledPrincipalByLoan.get(item.loanId) ?? zero,
            );
          return Object.freeze({
            ...item,
            endingPrincipal: closing,
            extraPrincipalPaid: extraPaid.isPositive() ? extraPaid : zero,
          });
        });
        const interestExpense = liabilityPeriods.reduce(
          (total, item) => total.plus(item.interestExpense),
          zero,
        );
        const realizedLoans = realizedMortgageLoans(candidateState);
        const principalIds = [...(kernel.liabilities?.principalIds ?? []), ...realizedLoans.map(loan => loan.principalLiabilityId)];
        const interestIds = [...(kernel.liabilities?.interestIds ?? []), ...realizedLoans.map(loan => loan.interestPayableLiabilityId)];
        const principalBefore = [...principalIds].reduce(
          (total, id) => total.plus(state.liabilities[id]?.balance ?? zero),
          zero,
        );
        const principalAfter = [...principalIds].reduce(
          (total, id) =>
            total.plus(candidateState.liabilities[id]?.balance ?? zero),
          zero,
        );
        const principalReduction = principalBefore.minus(principalAfter);
        const endingPrincipal = principalAfter;
        const outstandingInterest = [...interestIds].reduce(
          (total, id) =>
            total.plus(candidateState.liabilities[id]?.balance ?? zero),
          zero,
        );
        liability = Object.freeze({
          ...liabilityPeriods[liabilityPeriods.length - 1]!,
          liabilities: Object.freeze(consolidatedLiabilities),
          interestExpense,
          principalReduction,
          endingPrincipal,
          outstandingInterest,
          transactions: Object.freeze(
            liabilityPeriods.flatMap((item) => item.transactions),
          ),
          recognitions: Object.freeze(
            liabilityPeriods.flatMap((item) => item.recognitions),
          ),
          settlementProposals: Object.freeze(
            liabilityPeriods.flatMap((item) => item.settlementProposals),
          ),
          settlements: Object.freeze(
            liabilityPeriods.flatMap((item) => item.settlements),
          ),
          effects: Object.freeze(
            liabilityPeriods.flatMap((item) => item.effects),
          ),
          constraintOutcomes: Object.freeze(
            liabilityPeriods.flatMap((item) => item.constraintOutcomes),
          ),
          liquidityShortfalls: Object.freeze(
            liabilityPeriods.flatMap((item) => item.liquidityShortfalls),
          ),
          diagnostics: Object.freeze(
            liabilityPeriods.flatMap((item) => item.diagnostics),
          ),
          traceRefs:
            mergeTraceRefs(...liabilityPeriods.map((item) => item.traceRefs)) ??
            Object.freeze([]),
        });
      }
      });
      performance.measure("engine.validate_commit", () => {
        validateAuthoritativeState(candidateState);
        assertAuthoritativeStateCurrency(candidateState, runContext.baseCurrency);
        assertPrimitiveRuntimeStateConsistent(candidatePrimitiveState, candidateState);
      });
      const transactions = performance.measure("engine.trace_result", () => Object.freeze(
        [
          ...cashPeriods.flatMap((item) => item.transactions),
          ...investmentPeriods.flatMap((item) => item.transactions),
          ...liabilityPeriods.flatMap((item) => item.transactions),
          ...additionalFacts.flatMap(facts => facts.transactions ?? []),
        ].sort(
          (left, right) =>
            left.date.localeCompare(right.date) ||
            left.id.localeCompare(right.id),
        ),
      ));
      const statements = performance.measure("engine.statements_metrics", () => deriveStatements(
        candidateState,
        transactions,
        runContext.baseCurrency,
      ));
      const metrics = performance.measure("engine.statements_metrics", () => householdExecutionMetrics(
        candidateState,
        runContext.baseCurrency,
        compiled,
      ));
      const periodResult: HouseholdProjectionPeriodResult = performance.measure("engine.trace_result", () => {
      performance.counters({ detailedPeriodResultsMaterialized: 1 });
      const cashFlow =
        cashPeriods.length === 0 && medicare === undefined
          ? undefined
          : Object.freeze({
              ...(cashPeriods.some(item => item.payrollWithholding?.length) ? {
                payrollWithholding: Object.freeze(cashPeriods.flatMap(item => item.payrollWithholding ?? [])),
              } : {}),
              recurringIncomeRecognized: cashPeriods.reduce(
                (total, item) => total.plus(item.recurringIncomeRecognized),
                Money.zero(runContext.baseCurrency),
              ),
              recurringExpenseRecognized: cashPeriods.reduce(
                (total, item) => total.plus(item.recurringExpenseRecognized),
                Money.zero(runContext.baseCurrency),
              ),
              expenseCashSettlement: cashPeriods.reduce(
                (total, item) => total.plus(item.expenseCashSettlement),
                Money.zero(runContext.baseCurrency),
              ),
              endingCash: metrics.cash,
              outstandingExpenseObligations: medicare === undefined ? cashPeriods.at(-1)!.outstandingExpenseObligations
                : outstandingExpenseClaimsAmount(candidateState, runContext.baseCurrency),
              transactions: Object.freeze(
                cashPeriods.flatMap((item) => item.transactions),
              ),
              constraintOutcomes: Object.freeze(
                cashPeriods.flatMap((item) => item.constraintOutcomes),
              ),
              liquidityShortfalls: Object.freeze(
                cashPeriods.flatMap((item) => item.liquidityShortfalls),
              ),
              diagnostics: Object.freeze(
                cashPeriods.flatMap((item) => item.diagnostics),
              ),
              traceRefs:
                mergeTraceRefs(
                  prepared.cash?.traceRefs,
                  ...cashPeriods.map((item) => item.traceRefs),
                ) ?? Object.freeze([]),
            });
      const investments =
        investmentPeriods.length === 0
          ? undefined
          : Object.freeze({
              transactions: Object.freeze(
                investmentPeriods.flatMap((item) => item.transactions),
              ),
              investmentValue: metrics.investmentValue,
              contributionPrincipal: investmentPeriods.reduce(
                (total, item) => total.plus(item.contributionPrincipal),
                Money.zero(runContext.baseCurrency),
              ),
              fees: investmentPeriods.reduce(
                (total, item) => total.plus(item.fees),
                Money.zero(runContext.baseCurrency),
              ),
              unrealizedGain: investmentPeriods.reduce(
                (total, item) => total.plus(item.unrealizedGain),
                Money.zero(runContext.baseCurrency),
              ),
              traceRefs:
                mergeTraceRefs(
                  prepared.investments?.traceRefs,
                  ...investmentPeriods.map((item) => item.traceRefs),
                ) ?? Object.freeze([]),
            });
      const periodCapabilities = performance.measure("engine.capabilities", () => mergeOutputCapabilities([outputCapabilities, ...additionalFacts.map(fact => fact.outputCapabilities)]));
      return Object.freeze({
        period: Object.freeze({ ...period }),
        ...(periodCapabilities === undefined ? {} : { outputCapabilities: periodCapabilities }),
        statements,
        cash: metrics.cash,
        investmentValue: metrics.investmentValue,
        assets: metrics.totalAssets,
        liabilities: metrics.totalLiabilities,
        ...revolvingDebtBalances(compiled, candidateState),
        ...issuerCardMinimumEvidence(additionalFacts),
        netWorth: metrics.netWorth,
        transactions,
        constraintOutcomes: Object.freeze([
          ...cashPeriods.flatMap((item) => item.constraintOutcomes),
          ...liabilityPeriods.flatMap((item) => item.constraintOutcomes),
          ...additionalFacts.flatMap(facts => facts.constraintOutcomes ?? []),
        ]),
        liquidityShortfalls: Object.freeze([
          ...cashPeriods.flatMap((item) => item.liquidityShortfalls),
          ...liabilityPeriods.flatMap((item) => item.liquidityShortfalls),
          ...additionalFacts.flatMap(facts => facts.liquidityShortfalls ?? []),
        ]),
        traceRefs:
          mergeTraceRefs(
            periodTraceRefs,
            ...cashPeriods.map((item) => item.traceRefs),
            ...investmentPeriods.map((item) => item.traceRefs),
            ...liabilityPeriods.map((item) => item.traceRefs),
            ...additionalFacts.map(facts => facts.traceRefs),
          ) ?? Object.freeze([]),
        ...(cashFlow === undefined ? {} : { cashFlow }),
        ...(investments === undefined ? {} : { investments }),
        ...(liability === undefined ? {} : { liability }),
      });
      });
      medicareOverlap?.verifyWages(period);
      observations?.recheck();
      verifyCommittedPremiums(candidateState, period);
      observeFsaCashRunSources(participants, runContext, period, candidateState);
      medicare?.advance(state, candidateState, period);
      if (periodRetention?.retainDiagnostics === undefined || periodRetention.retainDiagnostics(period)) diagnostics.push(
        ...(prepared.cash?.diagnostics ?? []),
        ...cashPeriods.flatMap((item) => item.diagnostics),
        ...liabilityPeriods.flatMap((item) => item.diagnostics),
        ...additionalFacts.flatMap(facts => facts.diagnostics ?? []),
      );
      state = candidateState;
      if (observations) committedDebtChecks.push(observations.recheck);
      outputCapabilities = periodResult.outputCapabilities ?? outputCapabilities;
      primitiveState = candidatePrimitiveState;
      reachedThrough = period.end;
      performance.measure("engine.checkpoint", () => periodRetention?.checkpoint?.(period, state, primitiveState, runMetadata, outputCapabilities));
      periodRetention?.accept(periodResult);
      if (periodRetention === undefined || periodRetention.retain(period)) committed.push(periodResult);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      diagnostics.push(...error.issues);
      return performance.measure("engine.trace_result", () => Object.freeze({
        status: "incomplete",
        ...(outputCapabilities === undefined ? {} : { outputCapabilities }),
        runMetadata,
        requestedHorizon,
        stoppedAt: period.start,
        ...(reachedThrough === undefined ? {} : { reachedThrough }),
        state: materializeClosingState(),
        primitiveState: privateComparison ? primitiveState : materializePrimitiveRuntimeStateStore(primitiveState),
        periods: Object.freeze(committed),
        diagnostics: Object.freeze(diagnostics),
        displayInputs: display(runContext),
      }));
    }
  return performance.measure("engine.trace_result", () => Object.freeze({
    status: Object.values(outputCapabilities ?? {}).some(value => value.status === "incomplete") ? "incomplete" : "completed",
    ...(outputCapabilities === undefined ? {} : { outputCapabilities }),
    runMetadata,
    requestedHorizon,
    reachedThrough: reachedThrough ?? requestedHorizon.end,
    state: materializeClosingState(),
    primitiveState: privateComparison ? primitiveState : materializePrimitiveRuntimeStateStore(primitiveState),
    periods: Object.freeze(committed),
    diagnostics: Object.freeze(diagnostics),
    displayInputs: display(runContext),
  }));
};

export const runCompiledHouseholdProjection = (
  request: CompiledHouseholdProjectionRunInput,
  observer?: PerformanceObserver,
): CompiledHouseholdProjectionRunResult => {
  const performance = createPerformanceSession(observer);
  let result: CompiledHouseholdProjectionRunResult | undefined;
  let closingState: AuthoritativeState | undefined;
  let verifyMedicareRelease: (() => void) | undefined;
  let verifyConsumerDebtRelease: (() => void) | undefined;
  try {
    result = runCompiledHouseholdProjectionInternal(request, performance, undefined, state => {
      closingState = state;
    }, false, verify => { verifyMedicareRelease = verify; }, verify => { verifyConsumerDebtRelease = verify; });
  } finally {
    performance.finish();
  }
  // The materialized copy is private until release and has the same journal.
  // Use its indexed parent for observation after the performance callbacks.
  verifyMedicareRelease?.();
  verifyConsumerDebtRelease?.();
  observeFsaCashRunSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext);
  observeHouseholdPensionSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext);
  observeHouseholdFixedIncomeSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext, closingState ?? result.state);
  observeSsaNonpaymentSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext);
  observeAuthoritativeSourceHistory(closingState ?? result.state, request.runContext);
  if (!verifyMedicareRelease) qualifyHouseholdMedicareRunScope(request.runContext, [...(request.compiled.participants ?? []), ...(request.participants ?? [])],
    request.compiled.cashFlowInput?.householdId).verify();
  observeLifecycleCashSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext);
  return result;
};

export interface HouseholdForecastSummaryResult extends Omit<CompiledHouseholdProjectionRunResult, "periods"> {
  readonly resultTier: "summary";
  readonly periods: readonly HouseholdForecastSummaryPeriod[];
  /** Immutable opening boundary; no per-period state snapshots are retained for replay. */
  readonly replay: { readonly kernel: CompiledHouseholdKernel; readonly runContext: RunContext };
}

export interface HouseholdReplayCheckpoint {
  readonly runId: RunMetadata["runId"];
  readonly outputCapabilities?: import("./tax/contracts.js").TaxOutputCapabilities;
  readonly runtime: Readonly<Record<string, unknown>>;
  readonly at: Instant;
  readonly fingerprint: RunMetadata["inputFingerprint"];
  readonly state: AuthoritativeState;
  readonly primitiveState: PrimitiveRuntimeStateStore;
}

// Checkpoints are private persistent roots, not serialized per-period snapshots.
// Their audit trees share unchanged nodes with the execution stream. Transported
// forecasts without these optional roots can still replay from the opening basis.
const forecastCheckpoints = new WeakMap<object, readonly HouseholdReplayCheckpoint[]>();
const forecastTerminalRoots = new WeakMap<object, AuthoritativeState>();
const mixedReplayWageObservers = new WeakMap<object, () => void>();
const consumerDebtReplayObservers = new WeakMap<object, () => void>();
interface RestoredSourceHistory {
  readonly state: AuthoritativeState;
  readonly admitModel?: () => void;
}
const restoredReplayAdmission = new WeakMap<object, { readonly observe: () => void; readonly history?: RestoredSourceHistory }>();
const regeneratedMixedReplays = new WeakMap<object, { readonly terminal: AuthoritativeState;
  readonly checkpoints: readonly HouseholdReplayCheckpoint[] }>();
const regeneratedDebtReplays = new WeakMap<object, AuthoritativeState>();
const admittedFixedIncomeReplayRoots = new WeakMap<object, WeakSet<AuthoritativeState>>();
const retainFixedIncomeReplayRoot = (replay: object, state: AuthoritativeState): void => {
  let roots = admittedFixedIncomeReplayRoots.get(replay);
  if (roots === undefined) {
    roots = new WeakSet<AuthoritativeState>();
    admittedFixedIncomeReplayRoots.set(replay, roots);
  }
  roots.add(state);
};
const isMixedReplayKernel = (kernel: CompiledHouseholdKernel): boolean =>
  kernel.executable.participants?.some(isMixedMedicareAuthorityParticipant) === true;

/** Recheck independently supplied originals when a restored basis is actually used. */
export const registerRestoredReplayAdmission = (replay: HouseholdForecastSummaryResult["replay"],
  observe: () => void, history?: RestoredSourceHistory): void => {
  if (replay.kernel.executable.participants?.some(ownsHouseholdFixedIncome) &&
      (!history || !admittedFixedIncomeReplayRoots.get(replay)?.has(history.state)))
    throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: fixed-income history was not independently admitted");
  if (hasBoundConsumerDebt(replay.kernel.executable) &&
      (!history || history.state !== regeneratedDebtReplays.get(replay) && history.state !== forecastTerminalRoots.get(replay) ||
        consumerDebtReplayObservers.get(replay) === undefined))
    throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: consumer debt history was not independently admitted");
  if (isMixedReplayKernel(replay.kernel)) {
    if (!history || history.state !== regeneratedMixedReplays.get(replay)?.terminal && history.state !== forecastTerminalRoots.get(replay))
      throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: mixed Medicare terminal root was not independently admitted");
  } else if (history !== undefined) assertMedicareRouteHistoryRuntimeInactive(history.state);
  restoredReplayAdmission.set(replay, { observe, ...(history === undefined ? {} : { history }) });
};

/** Reobserve the exact admitted history without executing another forecast.
 * Restored bases retain their independently reconstructed terminal inventory. */
const observeForecastSourceRoot = (forecast: Pick<HouseholdForecastSummaryResult, "replay">,
  admit = restoredReplayAdmission.get(forecast.replay), requalifyModel = true): AuthoritativeState | undefined => {
  const { kernel, runContext } = forecast.replay;
  const participants = kernel.executable.participants ?? [];
  observeFsaCashRunSources(participants, runContext);
  observeHouseholdPensionSources(participants, runContext);
  observeSsaNonpaymentSources(participants, runContext);
  const mixed = isMixedReplayKernel(kernel);
  const scope = mixed ? undefined : qualifyHouseholdMedicareRunScope(runContext, participants, kernel.cash?.input.householdId);
  const observeSources = (state: AuthoritativeState) => {
    observeHouseholdFixedIncomeSources(participants, runContext, state);
    if (mixed) {
      const verifyWages = mixedReplayWageObservers.get(forecast.replay);
      if (verifyWages === undefined) throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: missing mixed Medicare execution admission");
      verifyWages();
    }
    observeAuthoritativeSourceHistory(state, runContext);
    scope?.verify();
  };
  if (admit !== undefined) {
    const history = admit.history;
    if (requalifyModel) history?.admitModel?.();
    admit.observe();
    consumerDebtReplayObservers.get(forecast.replay)?.();
    if (history !== undefined) observeSources(history.state);
    else scope?.verify();
    observeLifecycleCashSources(participants, runContext);
    return history !== undefined && isAuthoritativeCheckpointSnapshot(history.state) ? history.state : undefined;
  }
  const state = forecastTerminalRoots.get(forecast.replay);
  if (state === undefined) throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: missing source history root");
  consumerDebtReplayObservers.get(forecast.replay)?.();
  observeSources(state);
  observeLifecycleCashSources(participants, runContext);
  return state;
};

export const observeHouseholdForecastSources = (forecast: Pick<HouseholdForecastSummaryResult, "replay">): void => {
  observeForecastSourceRoot(forecast);
};

/** For outward callbacks within one independently restored selection whose
 * model snapshot is privately owned by the request. Retain that exact admitted
 * history and reread its publishers on every call. Ordinary replay and restore
 * entry points still independently qualify the model supplied to them. */
export const captureRestoredHouseholdSourceObservation = (forecast: Pick<HouseholdForecastSummaryResult, "replay">): (() => void) => {
  const admission = restoredReplayAdmission.get(forecast.replay);
  if (admission?.history === undefined) throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: missing restored source history");
  return () => { observeForecastSourceRoot(forecast, admission, false); };
};

/** Private committed root for encoding a delta against the last checkpoint. */
export const householdReplayTerminalRoot = (forecast: Pick<HouseholdForecastSummaryResult, "replay"> & Partial<Pick<HouseholdForecastSummaryResult, "state">>): AuthoritativeState => {
  const root = forecastTerminalRoots.get(forecast.replay) ?? restoredReplayAdmission.get(forecast.replay)?.history?.state;
  const fixedIncome = forecast.replay.kernel.executable.participants?.some(ownsHouseholdFixedIncome) === true;
  if (fixedIncome && root === undefined)
    throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: missing committed fixed-income root");
  if (isMixedReplayKernel(forecast.replay.kernel) && (root === undefined || !forecastCheckpoints.has(forecast)))
    throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: missing committed mixed Medicare root");
  const state = root ?? forecast.state;
  if (state === undefined) throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: missing committed terminal root");
  const snapshot = snapshotAuthoritativeCheckpoint(state, forecastCheckpoints.get(forecast)?.at(-1)?.state);
  // The snapshot has a new state identity. Operation realization (including
  // tax recognition) lives outside the authoritative records and must follow
  // the actual committed root into portable terminal execution evidence.
  if (root !== undefined) {
    restoreOperationRuntime(snapshot, operationRuntime(root));
    if (isMixedReplayKernel(forecast.replay.kernel) && forecastTerminalRoots.has(forecast.replay)) forecastTerminalRoots.set(forecast.replay, snapshot);
    if (fixedIncome) retainFixedIncomeReplayRoot(forecast.replay, snapshot);
  }
  return snapshot;
};

/** Non-materializing engineering evidence; never exports authoritative state. */
export const householdReplayCheckpointSelection = (
  forecast: Pick<HouseholdForecastSummaryResult, "replay" | "runMetadata" | "periods">, start?: Instant,
) => {
  const checkpoints = forecastCheckpoints.get(forecast) ?? [];
  const selected = start === undefined ? undefined : checkpoints.filter(value => value.at <= start).at(-1);
  return Object.freeze({ checkpointCount: checkpoints.length, retainedCheckpointStates: checkpoints.length,
    selectedCheckpointIndex: selected === undefined ? -1 : checkpoints.indexOf(selected),
    replayPrefixMonths: start === undefined ? 0 : forecast.periods.filter(period =>
      period.period.start >= (selected?.at ?? forecast.replay.runContext.simulationStart) && period.period.end <= start).length });
};

/** Materialized data only; private persistent indexes never cross transport. */
export const exportHouseholdReplayCheckpoints = (forecast: Pick<HouseholdForecastSummaryResult, "replay" | "runMetadata" | "periods">): readonly HouseholdReplayCheckpoint[] =>
{
  const checkpoints = Object.freeze((forecastCheckpoints.get(forecast) ?? []).map(checkpoint => Object.freeze({ ...checkpoint,
    state: materializeExecutionState(checkpoint.state),
    primitiveState: materializePrimitiveRuntimeStateStore(checkpoint.primitiveState),
  })));
  observeHouseholdForecastSources(forecast);
  return checkpoints;
};

/** Portable export consumes safe persistent views, not the legacy materialized
 * diagnostic API above. No additional history/cache is retained by this view. */
export const exportHouseholdReplayCheckpointRoots = (forecast: Pick<HouseholdForecastSummaryResult, "replay" | "runMetadata" | "periods">,
  observe?: (visited: number, changed: number) => void, observeMaterialization?: () => void): readonly HouseholdReplayCheckpoint[] => {
  let before: AuthoritativeState | undefined;
  return Object.freeze((forecastCheckpoints.get(forecast) ?? []).map(checkpoint => {
    const state = snapshotAuthoritativeCheckpoint(checkpoint.state, before, observe, observeMaterialization);
    before = state;
    return Object.freeze({ ...checkpoint, state, primitiveState: createPrimitiveRuntimeStateStore(checkpoint.primitiveState) });
  }));
};

/** Restore sparse continuation roots only after checking their immutable source. */
export const registerHouseholdReplayCheckpoints = (
  forecast: Pick<HouseholdForecastSummaryResult, "periods" | "runMetadata" | "replay">,
  checkpoints: readonly HouseholdReplayCheckpoint[],
  observe?: (counts: HouseholdReplayVerificationCounts) => void,
  observeState?: (fullMaterialization: boolean) => void,
): void => {
  const mismatch = (): never => { throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: invalid portable checkpoints"); };
  const { runContext, kernel } = forecast.replay;
  const mixed = isMixedReplayKernel(kernel);
  if (mixed && regeneratedMixedReplays.get(forecast.replay)?.checkpoints !== checkpoints) mismatch();
  if (canonicalSerialize(createRunMetadata(runContext, forecast.runMetadata.inputFingerprint)) !== canonicalSerialize(forecast.runMetadata)) mismatch();
  if (!Array.isArray(checkpoints)) mismatch();
  const expected = forecast.periods.filter((period, index) => (index + 1) % 12 === 0 && period.period.end < runContext.simulationEnd);
  if (checkpoints.length !== expected.length) mismatch();
  for (let index = 0; index < forecast.periods.length; index += 1) {
    const period = forecast.periods[index]!.period;
    if (canonicalSerialize(period) !== canonicalSerialize(kernel.horizon.periods[index] ?? null) ||
      period.start >= period.end || period.start !== (index === 0 ? runContext.simulationStart : forecast.periods[index - 1]!.period.end)) mismatch();
    const capabilities = forecast.periods[index]!.outputCapabilities;
    if (capabilities !== undefined && (capabilities === null || typeof capabilities !== "object" || Array.isArray(capabilities) ||
      Object.values(capabilities).some(value => !value || !["complete", "incomplete"].includes(value.status) ||
        !["tax_independent", "tax_affected"].includes(value.dependency) || !Array.isArray(value.diagnostics)))) mismatch();
  }
  // Compare every checkpoint's complete capability history with one scoped
  // exact-content dictionary. Canonical serialization here used to expand the
  // same projected-law catalog for every warning at all 54 checkpoints. Reuse
  // the exact replay comparator, retaining ordered occurrences and all fields.
  // This still validates corrupt siblings even when selecting the first month.
  if (!equalHouseholdReplaySummaries(checkpoints.map((checkpoint, index) => {
    const { outputCapabilities: _capabilities, ...period } = expected[index]!;
    return { ...period, ...(checkpoint.outputCapabilities === undefined ? {} : { outputCapabilities: checkpoint.outputCapabilities }) };
  }), expected, (phase, counts) => {
    if (phase === "economics_compared") { try { observe?.(counts); } catch { /* Observation only. */ } }
  })) mismatch();
  const restored = checkpoints.map((checkpoint, index) => {
    const period = expected[index]!;
    if (checkpoint.runId !== forecast.runMetadata.runId || checkpoint.at !== period.period.end || checkpoint.fingerprint !== forecast.runMetadata.inputFingerprint ||
      checkpoint.runtime === null || typeof checkpoint.runtime !== "object" || Array.isArray(checkpoint.runtime)) mismatch();
    const sparse = isAuthoritativeCheckpointSnapshot(checkpoint.state);
    if (!mixed) assertMedicareRouteHistoryRuntimeInactive(checkpoint.state);
    if (mixed && !sparse) mismatch();
    const state = sparse ? checkpoint.state : createAuthoritativeState(checkpoint.state);
    // Constructors validate materialized values, but may normalize malformed
    // identity/claim history. A portable checkpoint must already be exact;
    // silently repairing it would change the committed continuation basis.
    // Sparse roots were admitted with exact changed-row equality and complete
    // commitment/claim checks, then made immutable. Arbitrary public callers
    // still take the full constructor/equality boundary, including malformed
    // identity normalization and mutable materialized diagnostic exports.
    if (!sparse && canonicalSerialize(state) !== canonicalSerialize(checkpoint.state)) mismatch();
    try { observeState?.(!sparse); } catch { /* Measurement only. */ }
    assertAuthoritativeStateCurrency(state, runContext.baseCurrency);
    const metrics = householdExecutionMetrics(state, runContext.baseCurrency, kernel.executable);
    for (const [metric, key] of [["cash", "cash"], ["investmentValue", "investmentValue"], ["totalAssets", "assets"], ["totalLiabilities", "liabilities"], ["netWorth", "netWorth"]] as const)
      if (!metrics[metric].equals(period[key])) mismatch();
    const primitiveState = createPrimitiveRuntimeStateStore(checkpoint.primitiveState);
    assertPrimitiveRuntimeStateConsistent(primitiveState, state);
    return Object.freeze({ ...checkpoint, state: sparse ? state : createIndexedExecutionState(state), primitiveState });
  });
  forecastCheckpoints.set(forecast, Object.freeze(restored));
};

const collectHouseholdForecastSummary = (
  request: { readonly kernel: CompiledHouseholdKernel; readonly overlay?: HouseholdExecutionOverlay; readonly runContext: RunContext; readonly participants?: readonly HouseholdKernelParticipant[] },
  observer?: PerformanceObserver,
  privateComparison = false,
  stopAfter?: Instant,
): HouseholdForecastSummaryResult => {
  const baseKernel = request.overlay === undefined ? request.kernel : applyHouseholdExecutionOverlay(request.kernel, request.overlay, request.runContext);
  const kernel = request.participants === undefined ? baseKernel : applyHouseholdExecutionOverlay(baseKernel, {
    participants: [...(baseKernel.executable.participants ?? []), ...request.participants],
  }, request.runContext);
  const runContext = Object.freeze({ ...request.runContext, versions: Object.freeze({ ...request.runContext.versions }) });
  const performance = createPerformanceSession(observer);
  const summaries: HouseholdForecastSummaryPeriod[] = [];
  const checkpoints: HouseholdReplayCheckpoint[] = [];
  let terminalRoot: AuthoritativeState | undefined;
  let forecast: HouseholdForecastSummaryResult | undefined;
  let verifyMedicareRelease: (() => void) | undefined;
  let verifyConsumerDebtRelease: (() => void) | undefined;
  try {
    const result = runCompiledHouseholdProjectionInternal({
      compiled: { ...kernel.executable, executionKernel: kernel }, runContext,
    }, performance, {
      accept: () => {}, acceptSummary: period => { summaries.push(period); },
      ...(stopAfter === undefined ? {} : { stopAfter }),
      retain: () => false,
      checkpoint: (period, state, primitiveState, metadata, outputCapabilities) => {
        terminalRoot = state;
        // Twelve display periods is the initial engineering choice, not a
        // measured product budget. Never retain an unused terminal checkpoint.
        if ((summaries.length + 1) % 12 !== 0 || period.end >= runContext.simulationEnd) return;
        checkpoints.push(Object.freeze({ at: period.end, fingerprint: metadata.inputFingerprint, runId: metadata.runId,
          ...(outputCapabilities === undefined ? {} : { outputCapabilities }),
          runtime: operationRuntime(state),
          state: cloneAuthoritativeState(state), primitiveState: createPrimitiveRuntimeStateStore(primitiveState) }));
      },
    }, undefined, privateComparison, verify => { verifyMedicareRelease = verify; }, verify => { verifyConsumerDebtRelease = verify; });
    forecast = Object.freeze({ ...result, resultTier: "summary", periods: Object.freeze(summaries),
      replay: Object.freeze({ kernel, runContext }) });
    forecastCheckpoints.set(forecast, Object.freeze(checkpoints));
    forecastTerminalRoots.set(forecast.replay, terminalRoot ?? cloneAuthoritativeState(result.state));
    if (verifyMedicareRelease) mixedReplayWageObservers.set(forecast.replay, verifyMedicareRelease);
    if (verifyConsumerDebtRelease) consumerDebtReplayObservers.set(forecast.replay, verifyConsumerDebtRelease);
    performance.counters({ replayCheckpointsRetained: checkpoints.length, summaryPeriodsRetained: summaries.length });
  } finally {
    performance.finish();
  }
  const committedRoot = forecastTerminalRoots.get(forecast.replay)!;
  // A nonmixed, nonrestricted fixed-income summary is released by the public
  // wrapper below. No outward callback intervenes after this private collector.
  if (!isMixedReplayKernel(kernel) && committedRoot.fsaRestrictedEvents === undefined &&
      kernel.executable.participants?.some(ownsHouseholdFixedIncome)) return forecast;
  if (!privateComparison) {
    if (committedRoot.fsaRestrictedEvents !== undefined && !isMixedReplayKernel(kernel)) {
      observeForecastSourceRoot(forecast);
    } else {
      observeFsaCashRunSources(kernel.executable.participants, runContext);
      observeHouseholdPensionSources(kernel.executable.participants, runContext);
      observeHouseholdFixedIncomeSources(kernel.executable.participants, runContext, committedRoot);
      observeSsaNonpaymentSources(kernel.executable.participants, runContext);
      if (verifyMedicareRelease || verifyConsumerDebtRelease || committedRoot.fsaRestrictedEvents !== undefined || committedRoot.d2PostedTransactions !== undefined) {
        verifyMedicareRelease?.();
        verifyConsumerDebtRelease?.();
        observeAuthoritativeSourceHistory(committedRoot, runContext);
      }
      observeLifecycleCashSources(kernel.executable.participants, runContext);
    }
  }
  return forecast;
};

/** Direct summary evaluation. Financial operations are shared with the detailed adapter. */
export const runHouseholdForecastSummary = (
  request: Parameters<typeof collectHouseholdForecastSummary>[0],
  observer?: PerformanceObserver,
): HouseholdForecastSummaryResult => {
  const forecast = collectHouseholdForecastSummary(request, observer);
  // Preserve the legacy source-release path. Restricted history was already
  // observed by the collector after the last performance callback.
  if (!isMixedReplayKernel(forecast.replay.kernel) && forecastTerminalRoots.get(forecast.replay)?.fsaRestrictedEvents === undefined)
    observeHouseholdForecastSources(forecast);
  return forecast;
};

/** Regenerate cold replay evidence without releasing the private comparison run.
 * The restore caller observes the admitted archive at its own return boundary. */
export const assertHouseholdReplayRegenerates = (
  forecast: Pick<HouseholdForecastSummaryResult, "replay" | "periods" | "runMetadata">,
  terminal: AuthoritativeState,
  checkpoints: readonly HouseholdReplayCheckpoint[],
  includesDebtOriginals: boolean,
  terminalExecution?: Pick<HouseholdReplayCheckpoint, "primitiveState" | "runtime">,
): void => {
  const { kernel, runContext } = forecast.replay;
  const mixed = isMixedReplayKernel(kernel);
  const boundDebt = hasBoundConsumerDebt(kernel.executable);
  const boundBenefits = kernel.executable.participants?.some(participant => ownsHouseholdPension(participant) ||
    isSsaMedicareAuthorityParticipant(participant) && (participant.economicInputs as { readonly requiresModelSource?: true }).requiresModelSource === true) === true;
  const boundFixedIncome = kernel.executable.participants?.some(ownsHouseholdFixedIncome) === true;
  const boundRetirementCash = kernel.executable.participants?.some(ownsLifecycleCash) === true;
  const selectedHealth = kernel.executable.participants?.some(participant => ownsFsaCashParticipant(participant) &&
    (participant.version === "health-inventory/v3" || participant.version === "cash-inventory/v2")) === true;
  const expected = collectHouseholdForecastSummary({ kernel, runContext }, undefined, true,
    mixed || selectedHealth || boundBenefits || boundFixedIncome || boundRetirementCash ? forecast.periods.at(-1)?.period.end ?? runContext.simulationStart : undefined);
  const mismatch = (boundary: string): never => {
    // Regeneration may stop on a missing original. Observe the actual
    // archived postings before classifying the result as a replay mismatch.
    observeAuthoritativeSourceHistory(terminal, runContext);
    throw new Error(`HOUSEHOLD_REPLAY_BASIS_MISMATCH: ${boundDebt ? "consumer debt " : includesDebtOriginals ? "fixed loan " : ""}committed history differs from independent execution (${boundary})`);
  };
  if (canonicalSerialize(expected.runMetadata) !== canonicalSerialize(forecast.runMetadata)) mismatch("run metadata");
  if (!equalHouseholdReplaySummaries(expected.periods, forecast.periods)) mismatch("period summaries");
  const expectedAt = new Map((forecastCheckpoints.get(expected) ?? []).map(checkpoint => [checkpoint.at, checkpoint]));
  if (checkpoints.length !== expectedAt.size) mismatch("checkpoint count");
  const equal = (left: unknown, right: unknown) => canonicalSerialize(left) === canonicalSerialize(right);
  let archivedBefore = kernel.executable.reconciledOpeningState, expectedBefore = archivedBefore;
  const compare = (archived: AuthoritativeState, reconstructed: AuthoritativeState, boundary: string) => {
    const actual = authoritativeCheckpointDelta(archived, archivedBefore, equal);
    const regenerated = authoritativeCheckpointDelta(reconstructed, expectedBefore, equal);
    const legacyKeys = new Set<string>(), newKeys = new Set<string>();
    const oldAdds = new Set(actual.identities.externalIdempotencyKeys?.add);
    const newAdds = new Set(regenerated.identities.externalIdempotencyKeys?.add);
    const recordKeys = Object.keys(regenerated.records);
    for (const key of mixed || boundDebt || selectedHealth || boundBenefits || boundFixedIncome || boundRetirementCash ? new Set([...recordKeys, ...Object.keys(actual.records)]) : recordKeys) {
      const old = actual.records[key]!, next = regenerated.records[key]!;
      if (!old || !next) mismatch(`${boundary} records: ${key}`);
      if (equal(old, next)) continue;
      if (mixed || selectedHealth || key !== "d2PostedTransactions" || old.present !== next.present || !equal(old.remove, next.remove) ||
          !equal(Object.keys(old.set).sort(), Object.keys(next.set).sort())) mismatch(`${boundary} records: ${key}`);
      for (const [id, expected] of Object.entries(next.set)) {
        const observed = old.set[id];
        if (equal(observed, expected)) continue;
        const pair = legacyPaidExpenseReplayCommitments(observed as D2PostedTransactionProof, expected as D2PostedTransactionProof);
        if (!pair || !oldAdds.has(pair.archived) || !newAdds.has(pair.regenerated) ||
            legacyKeys.has(pair.archived) || newKeys.has(pair.regenerated))
          return mismatch(`${boundary} posting proof: ${id}`);
        legacyKeys.add(pair.archived);
        newKeys.add(pair.regenerated);
      }
    }
    const identityKeys = Object.keys(regenerated.identities);
    for (const key of boundDebt || selectedHealth || boundBenefits || boundFixedIncome || boundRetirementCash ? new Set([...identityKeys, ...Object.keys(actual.identities)]) : identityKeys) {
      const old = actual.identities[key]!, next = regenerated.identities[key]!;
      if (!old || !next) mismatch(`${boundary} identities: ${key}`);
      if (key === "externalIdempotencyKeys" && legacyKeys.size) {
        if (!equal(old.remove, next.remove) ||
            !equal(old.add.filter(id => !legacyKeys.has(id)), next.add.filter(id => !newKeys.has(id))))
          mismatch(`${boundary} identities: ${key}`);
      } else if (!equal(old, next)) mismatch(`${boundary} identities: ${key}`);
    }
    archivedBefore = archived;
    expectedBefore = reconstructed;
  };
  for (const checkpoint of checkpoints) {
    const reconstructed = expectedAt.get(checkpoint.at) ?? mismatch("checkpoint frontier");
    if (!equal(checkpoint.primitiveState, reconstructed.primitiveState) ||
        !equal(checkpoint.runtime, reconstructed.runtime)) mismatch("checkpoint runtime");
    compare(checkpoint.state, reconstructed.state, "checkpoint");
  }
  const expectedTerminal = forecastTerminalRoots.get(expected.replay)!;
  compare(terminal, expectedTerminal, "terminal");
  if (terminalExecution !== undefined || mixed || boundFixedIncome || boundRetirementCash || hasCurrentRevolvingDebt(kernel.executable)) {
    if (terminalExecution === undefined) return mismatch("terminal runtime missing");
    if (!equal(terminalExecution.primitiveState, expected.primitiveState)) mismatch("terminal primitive runtime");
    if (!equal(terminalExecution.runtime, operationRuntime(expectedTerminal))) mismatch("terminal operation runtime");
  }
  if (mixed && isAuthoritativeCheckpointSnapshot(terminal) && checkpoints.every(checkpoint => isAuthoritativeCheckpointSnapshot(checkpoint.state))) {
    regeneratedMixedReplays.set(forecast.replay, { terminal, checkpoints });
    mixedReplayWageObservers.set(forecast.replay, mixedReplayWageObservers.get(expected.replay)!);
  }
  if (boundDebt) {
    regeneratedDebtReplays.set(forecast.replay, terminal);
    consumerDebtReplayObservers.set(forecast.replay, consumerDebtReplayObservers.get(expected.replay)!);
  }
  if (boundFixedIncome && isAuthoritativeCheckpointSnapshot(terminal)) retainFixedIncomeReplayRoot(forecast.replay, terminal);
};

export type HouseholdReplayPhase = "replay_started" | "replay_executed" | "verification_started"
  | "summary_materialized" | "capabilities_compared" | "economics_compared" | "replay_verified" | "replay_mismatched";
export interface HouseholdReplayVerificationCounts {
  readonly uniqueCatalogCount: number;
  readonly diagnosticKeysComputed: number;
  readonly diagnosticOccurrencesCompared: number;
  readonly capabilityPairsCompared: number;
  readonly economicPeriodsCompared: number;
  /** String code-unit counts, not serialized wire bytes or physical heap. */
  readonly uniqueCatalogChars: number;
  readonly diagnosticKeyChars: number;
  readonly economicSummaryChars: number;
}

/** Exact equality without expanding full catalogs into every output/history.
 * One dictionary spans both sources: even similarly shaped catalogs get
 * different keys unless their complete content strings are equal. Caches live
 * only for this synchronous verification; no caller-owned key survives it.
 */
export const equalHouseholdReplaySummaries = (
  actual: readonly HouseholdForecastSummaryPeriod[], expected: readonly HouseholdForecastSummaryPeriod[],
  phase?: (phase: "capabilities_compared" | "economics_compared", counts: HouseholdReplayVerificationCounts) => void,
): boolean => {
  const diagnosticKey = createTaxDiagnosticKey();
  const keys = new WeakMap<TaxCapabilityDiagnostic, string>();
  const catalogs = new Set<string>();
  const pairs = new WeakMap<TaxOutputCapabilities[string], WeakSet<TaxOutputCapabilities[string]>>();
  let diagnosticKeysComputed = 0, diagnosticOccurrencesCompared = 0, capabilityPairsCompared = 0, economicPeriodsCompared = 0;
  let uniqueCatalogChars = 0, diagnosticKeyChars = 0, economicSummaryChars = 0;
  const report = (value: "capabilities_compared" | "economics_compared") => {
    try { phase?.(value, { uniqueCatalogCount: catalogs.size, diagnosticKeysComputed,
      diagnosticOccurrencesCompared, capabilityPairsCompared, economicPeriodsCompared,
      uniqueCatalogChars, diagnosticKeyChars, economicSummaryChars }); } catch { /* Observation only. */ }
  };
  const catalog = (value: string) => {
    if (!catalogs.has(value)) { catalogs.add(value); uniqueCatalogChars += value.length; }
  };
  const key = (diagnostic: TaxCapabilityDiagnostic) => {
    let value = keys.get(diagnostic);
    if (value === undefined) {
      if (diagnostic.projectedLaw) {
        catalog(diagnostic.projectedLaw.catalogFingerprint);
        if (diagnostic.projectedLaw.assumption) catalog(diagnostic.projectedLaw.assumption.catalogFingerprint);
      }
      value = diagnosticKey(diagnostic); keys.set(diagnostic, value); diagnosticKeysComputed++; diagnosticKeyChars += value.length;
    }
    return value;
  };
  const capabilitiesEqual = (left: TaxOutputCapabilities | undefined, right: TaxOutputCapabilities | undefined): boolean => {
    if (left === undefined || right === undefined) return left === right;
    const fields = Object.keys(left).sort();
    if (canonicalSerialize(fields) !== canonicalSerialize(Object.keys(right).sort())) return false;
    for (const field of fields) {
      const a = left[field]!, b = right[field]!;
      if (pairs.get(a)?.has(b)) continue;
      capabilityPairsCompared++;
      const { diagnostics: ad, ...am } = a, { diagnostics: bd, ...bm } = b;
      if (canonicalSerialize(am) !== canonicalSerialize(bm) || ad.length !== bd.length) return false;
      for (let index = 0; index < ad.length; index++) {
        diagnosticOccurrencesCompared++;
        if (key(ad[index]!) !== key(bd[index]!)) return false;
      }
      let matches = pairs.get(a);
      if (!matches) { matches = new WeakSet(); pairs.set(a, matches); }
      matches.add(b);
    }
    return true;
  };
  const capabilitiesMatch = actual.length === expected.length && actual.every((period, index) =>
    capabilitiesEqual(period.outputCapabilities, expected[index]!.outputCapabilities));
  report("capabilities_compared");
  if (!capabilitiesMatch) return false;
  // Only capabilities are removed. All other fields, including explanation
  // bindings, periods, financial values and future summary fields stay exact.
  const economicsMatch = actual.every((period, index) => {
    const { outputCapabilities: _actual, ...a } = period;
    const { outputCapabilities: _expected, ...b } = expected[index]!;
    economicPeriodsCompared++;
    const left = canonicalSerialize(a), right = canonicalSerialize(b);
    economicSummaryChars += left.length + right.length;
    return left === right;
  });
  report("economics_compared");
  return economicsMatch;
};

/** Regenerate only the selected evidence warehouse from the immutable opening boundary. */
export const replayHouseholdForecastWindow = (
  forecast: Pick<HouseholdForecastSummaryResult, "periods" | "runMetadata" | "replay">,
  selectedWindow: Period,
  observer?: PerformanceObserver,
  phase?: (phase: HouseholdReplayPhase, counts?: HouseholdReplayVerificationCounts) => void,
): CompiledHouseholdProjectionRunResult => replayHouseholdWindowEvidence(forecast, selectedWindow, observer, phase).result;

/** Source release and replay verification are shared with all other
 * callers. Window-local lookup keys stay out of the serialized forecast. */
export const replayHouseholdWindowEvidence = (
  forecast: Pick<HouseholdForecastSummaryResult, "periods" | "runMetadata" | "replay">,
  selectedWindow: Period,
  observer?: PerformanceObserver,
  phase?: (phase: HouseholdReplayPhase, counts?: HouseholdReplayVerificationCounts) => void,
): { result: CompiledHouseholdProjectionRunResult; healthKeys: ReturnType<typeof addedHealthEventKeys> } => {
  const report = (value: HouseholdReplayPhase, counts?: HouseholdReplayVerificationCounts) => {
    try { phase?.(value, counts); } catch { /* Measurement cannot affect replay. */ }
  };
  const { kernel, runContext } = forecast.replay;
  const selected = forecast.periods.filter(period => period.period.start >= selectedWindow.start && period.period.end <= selectedWindow.end);
  if (selectedWindow.start >= selectedWindow.end || selected.length === 0 ||
      selected[0]!.period.start !== selectedWindow.start || selected[selected.length - 1]!.period.end !== selectedWindow.end)
    throw new ValidationError({ severity: "error", code: "HOUSEHOLD_REPLAY_WINDOW_INVALID",
      message: "Replay requires an aligned window of successfully committed forecast periods.", entityType: "household_projection" });
  const performance = createPerformanceSession(observer);
  let result: CompiledHouseholdProjectionRunResult | undefined;
  let replayedRoot: AuthoritativeState | undefined;
  let windowOpening = kernel.executable.reconciledOpeningState;
  let verifyMedicareRelease: (() => void) | undefined;
  let verifyConsumerDebtRelease: (() => void) | undefined;
  try {
    const admission = restoredReplayAdmission.get(forecast.replay);
    // Mixed replay admits the execution sources below and independently
    // reobserves the archived basis after the last replay callback.
    if (phase !== undefined && !isMixedReplayKernel(kernel)) observeForecastSourceRoot(forecast);
    else admission?.history?.admitModel?.();
    const checkpoint = (forecastCheckpoints.get(forecast) ?? []).filter(value => value.at <= selectedWindow.start).at(-1);
    windowOpening = checkpoint?.state ?? windowOpening;
    report("replay_started");
    const replay = runCompiledHouseholdProjectionInternal({
      compiled: { ...kernel.executable, executionKernel: kernel }, runContext,
    }, performance, { accept: () => {}, retain: period => period.start >= selectedWindow.start && period.end <= selectedWindow.end,
      ...(checkpoint === undefined ? {} : { resume: checkpoint }), stopAfter: selectedWindow.end,
      retainDiagnostics: period => period.start >= selectedWindow.start,
      checkpoint: (period, state) => {
        if (period.end <= selectedWindow.start) windowOpening = state;
        replayedRoot = state;
      } }, undefined, false,
      verify => { verifyMedicareRelease = verify; }, verify => { verifyConsumerDebtRelease = verify; });
    report("replay_executed");
    performance.counters({ replayCheckpointResumes: checkpoint === undefined ? 0 : 1,
      replayDetailPeriodsMaterialized: replay.periods.length });
    report("verification_started");
    const summaries = replay.periods.map(summarizeHouseholdPeriod);
    report("summary_materialized");
    const summariesMatch = equalHouseholdReplaySummaries(summaries, selected, report);
    if (canonicalSerialize(replay.runMetadata) !== canonicalSerialize(forecast.runMetadata) || !summariesMatch) {
      // A replay can stop short after an original is withdrawn, including a
      // lender occurrence that had no funded posting in the archived state.
      // Reobserve the archived basis before classifying an economic mismatch.
      observeForecastSourceRoot(forecast);
      const sourceDenial = replay.diagnostics.find(issue => issue.code === "FIXED_LOAN_ORIGINAL_NOT_ADMITTED" ||
        issue.code === "B1_DEBT_ORIGINAL_NOT_ADMITTED" || issue.code === "B1_DEBT_ORIGINAL_CHANGED");
      if (sourceDenial !== undefined) throw new ValidationError(sourceDenial);
      report("replay_mismatched");
      throw new ValidationError({ severity: "error", code: "HOUSEHOLD_REPLAY_BASIS_MISMATCH",
        message: "Immutable forecast artifacts did not reproduce the displayed forecast exactly.", entityType: "household_projection" });
    }
    report("replay_verified");
    result = Object.freeze({ ...replay, requestedHorizon: Object.freeze({ ...selectedWindow }) });
  } finally {
    performance.finish();
  }
  const archivedRoot = observeForecastSourceRoot(forecast);
  verifyConsumerDebtRelease?.();
  const selectedRoot = replayedRoot ?? result.state;
  if (archivedRoot === undefined || !equalAuthoritativeSourceHistory(archivedRoot, selectedRoot)) {
    verifyMedicareRelease?.();
    observeAuthoritativeSourceHistory(selectedRoot, runContext);
  }
  observeLifecycleCashSources(kernel.executable.participants, runContext);
  return { result, healthKeys: addedHealthEventKeys(windowOpening, selectedRoot) };
};
