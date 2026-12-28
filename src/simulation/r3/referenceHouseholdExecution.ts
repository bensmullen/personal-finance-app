/** Frozen pre-R3 reference at 2d10b02; imported only by bounded equivalence tests.
 * Keep financial behavior unchanged here; production uses householdExecution.ts. */
import type { AccountingTransaction } from "../../accounting/index.js";
import { ValidationError, createPerformanceSession, type PerformanceObserver, type PerformanceSession, type ValidationIssue } from "../../diagnostics/index.js";
import type {
  ConstraintOutcome,
  LiquidityShortfall,
} from "../../funding/index.js";
import { modeledIncomeFingerprintInput } from "../d2/integration/householdWages/modeledPayroll.js";
import { fixedLoanDebitDenial } from "../d2/integration/fixedLoanOriginalBridge/bank.js";
import { createDebtPeriodObservations, recheckDebtObservationPhase, withFixedLoanOriginalObservations, withoutDebtObservationCapture } from "../d2/integration/fixedLoanOriginalBridge/observation.js";
import { hasBoundConsumerDebt } from "../d2/integration/b1Shared/references.js";
import { ownsAftertaxPremiumGuard, planPremiumGuardDispatch } from "../d2/integration/aftertaxPremiums/index.js";
import { assertFsaCashFactoryIdentity, observeFsaCashRunSources, ownsFsaCashParticipant, withFsaPayrollPredecessor } from "../d2/integration/healthShared/fsaCashAuthority.js";
import { observeHouseholdPensionSources, ownsHouseholdPension } from "../d2/retirement/benefits/pensionOriginalBinding/household.js";
import { assertHouseholdFixedIncomeOperationOwner, observeHouseholdFixedIncomeSources, ownsHouseholdFixedIncome } from "../d2/fixedIncome/household.js";
import { observeSsaNonpaymentSources } from "../d2/integration/ssaMedicare/nonpaymentObservation.js";
import { isRunBoundLifecycleCashOperation, observeLifecycleCashSources, ownsLifecycleCash, ownsRunBoundLifecycleCash } from "../d2/integration/retirementLifecycle/observation.js";
import { assertIssuerCardMinimumOwner, issuerCardMinimumEvidence, revolvingDebtBalances } from "../d2/integration/b1Shared/execution.js";
import { assertMixedMedicareCashContention, mixedMedicareOverlapGuard,
  prepareMixedMedicareOperations } from "../d2/integration/medicareRoutes/execution.js";
import { assertBenefitTaxOwner, registerReferenceParticipantInputs, type HouseholdKernelParticipant } from "../householdExecution.js";
import { operationRuntime, restoreOperationRuntime, type OperationState } from "./operations.js";
import { createOutputCapabilityMerger } from "./capabilities.js";
import { householdExecutionMetrics } from "./metrics.js";
import type { HouseholdOperationFacts } from "./domainOperations.js";
import type { TaxOutputCapabilities } from "../tax/contracts.js";
import {
  calculationTraceId,
  calculationTraceRef,
  mergeTraceRefs,
  type CalculationTraceRef,
} from "../../lineage/index.js";
import {
  assertAuthoritativeStateCurrency,
  assertOrdinaryWorkPreservesMedicareArchive,
  admitS4OpeningSources,
  cloneAuthoritativeState,
  createIndexedExecutionState,
  indexHouseholdMedicareFrontier,
  isCanonicalTaxParticipant,
  isConsumerDebtOriginalParticipant,
  isDomainMechanicsParticipant,
  isMixedMedicareAuthorityParticipant,
  isSsaMedicareAuthorityParticipant,
  isOwnedHouseholdCallbackParticipant,
  outstandingExpenseClaimsAmount,
  materializeExecutionState,
  registerMedicareExecutionFork,
  qualifyHouseholdMedicareRunScope,
  observeAuthoritativeSourceHistory,
  registerAuthoritativeIdentity,
  validateAuthoritativeState,
  type AuthoritativeState,
} from "../../state/index.js";
import { deriveStatements, type Statements } from "../../statements/index.js";
import { utcMonthlyPeriods, type Instant, type Period } from "../../time/index.js";
import { Money } from "../../values/index.js";
import { deriveHouseholdClosingMetrics } from "../householdProjection.js";
import {
  assertConsumerDebtContention,
  buildHouseholdScheduledPlan,
  type HouseholdContentionPolicy,
  type HouseholdWorkDescriptor,
} from "../intraperiodScheduler.js";
import {
  executePreparedVerticalSlice2Occurrence,
  prepareVerticalSlice2Period,
  type PreparedVerticalSlice2Occurrence,
  type PreparedVerticalSlice2Period,
} from "./referenceVerticalSlice2.js";
import {
  executePreparedVerticalSlice3Operation,
  prepareVerticalSlice3Period,
  type PreparedVerticalSlice3Operation,
  type PreparedVerticalSlice3Period,
} from "./referenceVerticalSlice3.js";
import {
  executePreparedVerticalSlice4Operation,
  prepareVerticalSlice4Period,
  type PreparedVerticalSlice4Operation,
  type PreparedVerticalSlice4Period,
} from "./referenceVerticalSlice4.js";
import {
  assertPrimitiveRuntimeStateConsistent,
  createPrimitiveRuntimeStateStore,
  type PrimitiveRuntimeStateStore,
} from "../period.js";
import {
  assertRunContext,
  canonicalSerialize,
  createInputFingerprint,
  createRunMetadata,
  type RunContext,
  type RunMetadata,
} from "../run.js";
import type {
  VerticalSlice2Input,
  VerticalSlice2PeriodResult,
} from "../verticalSlice2.js";
import type {
  VerticalSlice3Input,
  VerticalSlice3PeriodResult,
} from "../verticalSlice3.js";
import type {
  VerticalSlice4ConstraintOutcome,
  VerticalSlice4Input,
  VerticalSlice4LiquidityShortfall,
  VerticalSlice4PeriodResult,
} from "../verticalSlice4.js";

export interface HouseholdProjectionPeriodResult {
  readonly outputCapabilities?: TaxOutputCapabilities;
  readonly period: Period;
  readonly statements: Statements;
  readonly cash: Money;
  readonly investmentValue: Money;
  readonly assets: Money;
  readonly liabilities: Money;
  readonly issuerCardMinimums?: readonly import("./domainOperations.js").IssuerCardMinimumEvidence[];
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
  readonly nonInvestmentPositionIds?: readonly string[];
  readonly participants?: readonly HouseholdKernelParticipant[];
}
export interface CompiledHouseholdProjectionRunInput {
  readonly runContext: RunContext;
  readonly compiled: ExecutableHouseholdProjection;
  readonly participants?: readonly HouseholdKernelParticipant[];
}
export interface CompiledHouseholdProjectionRunResult {
  readonly outputCapabilities?: TaxOutputCapabilities;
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

let mixedExecutionFork: Parameters<Parameters<typeof registerMedicareExecutionFork>[1]>[0];
registerMedicareExecutionFork("reference", fork => { mixedExecutionFork = fork; });
let bindParticipantInput: Parameters<Parameters<typeof registerReferenceParticipantInputs>[0]>[0];
registerReferenceParticipantInputs(bind => { bindParticipantInput = bind; });

const display = (context: RunContext) =>
  Object.freeze({
    asOf: context.asOf,
    dataCutoff: context.dataCutoff,
    generatedForecastFactKind: "model_generated" as const,
  });

const appendEventPreparationIdentities = (
  state: AuthoritativeState,
  prepared: PreparedVerticalSlice2Period,
): number => {
  // Both candidates share an opening. Event preparation registers only the
  // occurrence identities emitted by its primitive work.
  let appended = 0;
  for (const occurrence of prepared.eventOccurrenceIdentities) {
    if (!state.identities.generatedOccurrenceKeys.includes(occurrence)) {
      registerAuthoritativeIdentity(state.identities, "generatedOccurrenceKeys", occurrence);
      appended += 1;
    }
  }
  return appended;
};

type InstantExecution = {
  readonly debitDenials: ReadonlyMap<string, string>;
  readonly state: AuthoritativeState;
  readonly primitiveState: PrimitiveRuntimeStateStore;
  readonly cashPeriods: readonly VerticalSlice2PeriodResult[];
  readonly investmentPeriods: readonly HouseholdInvestmentOperationResult[];
  readonly liabilityPeriods: readonly VerticalSlice4PeriodResult[];
  /** Already-posted extra principal sits outside required-service period rows. */
  readonly extraPrincipalTransactions: readonly AccountingTransaction[];
  readonly extraPrincipalTraceRefs: readonly CalculationTraceRef[];
  readonly extensionFacts: readonly HouseholdOperationFacts[];
};

/** Internal operation facts only; never a fabricated standalone VS3 result. */
type HouseholdInvestmentOperationResult = {
  readonly transactions: readonly AccountingTransaction[];
  readonly contributionPrincipal: Money;
  readonly fees: Money;
  readonly unrealizedGain: Money;
  readonly traceRefs: readonly CalculationTraceRef[];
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

export const linearizations = (
  items: readonly HouseholdWorkDescriptor[],
  edges: readonly { readonly before: string; readonly after: string }[],
): readonly (readonly HouseholdWorkDescriptor[])[] => {
  const byId = new Map(items.map((item) => [item.id, item]));
  const result: HouseholdWorkDescriptor[][] = [];
  const visit = (
    remaining: Set<string>,
    ordered: HouseholdWorkDescriptor[],
  ): void => {
    if (remaining.size === 0) {
      result.push(ordered);
      return;
    }
    const ready = [...remaining]
      .filter((id) =>
        edges
          .filter((edge) => edge.after === id && remaining.has(edge.before))
          .every((edge) => !remaining.has(edge.before)),
      )
      .sort();
    for (const id of ready) {
      const next = new Set(remaining);
      next.delete(id);
      visit(next, [...ordered, byId.get(id)!]);
    }
  };
  visit(new Set(items.map((item) => item.id)), []);
  return Object.freeze(result.map((order) => Object.freeze(order)));
};

/** Select the first leaf of the historical lexical traversal without
 * enumerating its siblings. Each ready item can be removed without affecting
 * whether the residual graph contains a cycle. */
export const firstReferenceDependencyOrder = (
  items: readonly HouseholdWorkDescriptor[],
  edges: readonly { readonly before: string; readonly after: string }[],
): readonly HouseholdWorkDescriptor[] | undefined => {
  const remaining = new Map(items.map((item) => [item.id, item]));
  const ids = [...remaining.keys()].sort();
  const predecessors = new Map<string, Set<string>>();
  for (const { before, after } of edges) {
    if (!remaining.has(before) || !remaining.has(after)) continue;
    const incoming = predecessors.get(after) ?? new Set<string>();
    incoming.add(before);
    predecessors.set(after, incoming);
  }
  const ordered: HouseholdWorkDescriptor[] = [];
  while (remaining.size > 0) {
    const ready = ids.find((id) =>
      remaining.has(id) && ![...(predecessors.get(id) ?? [])].some((before) => remaining.has(before)),
    );
    if (ready === undefined) return undefined;
    ordered.push(remaining.get(ready)!);
    remaining.delete(ready);
  }
  return Object.freeze(ordered);
};

const outcomeSignature = (execution: InstantExecution, includesFixedIncome = false): string => {
  const transactions = [
      ...execution.cashPeriods,
      ...execution.investmentPeriods,
      ...execution.liabilityPeriods,
    ]
      .flatMap((period) => period.transactions)
      .map((transaction) => ({
        id: transaction.id,
        type: transaction.type,
        date: transaction.date,
        legs: transaction.legs,
      }));
  return canonicalSerialize({
    state: execution.state,
    primitiveState: execution.primitiveState,
    transactions: includesFixedIncome ? transactions.map(canonicalSerialize).sort() : transactions,
    constraints: [...execution.cashPeriods, ...execution.liabilityPeriods]
      .flatMap((period) => period.constraintOutcomes)
      .map((outcome) => outcome),
    shortfalls: [
      ...execution.cashPeriods.flatMap((period) => period.liquidityShortfalls),
      ...execution.liabilityPeriods.flatMap(
        (period) => period.liquidityShortfalls,
      ),
    ] as readonly unknown[],
  });
};

// The period reports the closing BANK state, not the cash balance sampled
// immediately after an individual pension receipt. Independent same-instant
// Treasury receipts may change that sample without changing any posting.
// Keep every other extension fact, including all funding and tax evidence.
const fixedIncomeExtensionSignature = (facts: readonly HouseholdOperationFacts[]): readonly string[] =>
  facts.map(fact => {
    if (fact.cash === undefined) return canonicalSerialize(fact);
    const { endingCash: _endingCash, ...cash } = fact.cash;
    return canonicalSerialize({ ...fact, cash });
  }).sort();

/** The authoritative PR20 execution path: one state/runtime stream and one commit per month. */
const runCompiledHouseholdProjectionInternal = (
  request: CompiledHouseholdProjectionRunInput,
  performance: PerformanceSession,
  retainMedicareRelease: (verify: () => void) => void,
  retainClosingState: (state: AuthoritativeState) => void,
  retainConsumerDebtRelease: (verify: () => void) => void,
): CompiledHouseholdProjectionRunResult => {
  const { runContext, compiled } = request;
  const observeBoundDebt = hasBoundConsumerDebt({ ...compiled,
    participants: [...(compiled.participants ?? []), ...(request.participants ?? [])] });
  const requestedParticipants = [...(compiled.participants ?? []), ...(request.participants ?? [])];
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
  if (observeBoundDebt) retainConsumerDebtRelease(observeCommittedDebt);
  assertRunContext(runContext);
  const participants = [...(compiled.participants ?? []), ...(request.participants ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  assertBenefitTaxOwner(participants);
  if (String(runContext.scenarioId) !== compiled.scenarioIdentity)
    throw new ValidationError({
      severity: "error",
      code: "HOUSEHOLD_SCENARIO_MISMATCH",
      message:
        "Compiled scenario identity must equal the run context scenario.",
      entityType: "household_projection",
    });
  const periods = utcMonthlyPeriods(
    runContext.simulationStart,
    compiled.executionMonths,
  );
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
  performance.measure("engine.validate_commit", () => {
    performance.counters({ referenceOpeningSourceAdmissions: 1 });
    admitS4OpeningSources(compiled.reconciledOpeningState, runContext);
  });
  let state = performance.measure("engine.period_fork", () => {
    performance.counters({ referenceOpeningForks: 1 });
    return compiled.reconciledOpeningState.medicareRouteMonths === undefined
      ? createIndexedExecutionState(cloneAuthoritativeState(compiled.reconciledOpeningState))
      : cloneAuthoritativeState(compiled.reconciledOpeningState);
  });
  const medicare = indexHouseholdMedicareFrontier(runContext, state, participants, compiled.cashFlowInput?.householdId);
  const materializeClosingState = () => {
    retainClosingState(state);
    return materializeExecutionState(state);
  };
  const overlap = medicare && mixedMedicareOverlapGuard(medicare, runContext, compiled, participants, state);
  medicare?.observeOpening();
  const ownsHealth = (participant: HouseholdKernelParticipant) =>
    ownsAftertaxPremiumGuard(participant) || ownsFsaCashParticipant(participant);
  const hasHealthWork = participants.some(ownsHealth) ||
    compiled.cashFlowInput?.incomes.some(stream => Boolean(stream.householdWageSource?.health || stream.householdWageSource?.fsa ||
      stream.householdWageSource?.version === "household-wage-source/v2")) === true;
  const { verifyCommitted: verifyCommittedPremiums } = planPremiumGuardDispatch(participants,
    compiled.cashFlowInput?.expenses ?? [], compiled.cashFlowInput?.householdId, () => {}, false);
  const ownsBenefit = (participant: HouseholdKernelParticipant) =>
    ownsHouseholdPension(participant) || isSsaMedicareAuthorityParticipant(participant) || ownsHouseholdFixedIncome(participant) || ownsLifecycleCash(participant);
  const hasBenefitWork = participants.some(ownsBenefit);
  // Admit the same owned D1 extension through the reference scheduler.
  // Preserve the frozen built-in calculations and exclude arbitrary callbacks.
  const hasDomainWork = participants.some(isDomainMechanicsParticipant);
  // Forecast payroll with an elected plan also needs the compiler-owned
  // tax close, even in a household with no other integrated participants.
  const hasWorkplacePayroll = compiled.cashFlowInput?.incomes.some(stream =>
    stream.modeledPayroll && stream.payrollContributions?.some(a => a.policy.character.endsWith("_401k")));
  const hasIntegratedWork = Boolean(medicare || observeBoundDebt || hasHealthWork || hasBenefitWork || hasDomainWork || hasWorkplacePayroll);
  const additional = medicare === undefined ? participants.filter(participant =>
    isConsumerDebtOriginalParticipant(participant) || ownsHealth(participant) || ownsBenefit(participant) ||
    isDomainMechanicsParticipant(participant) || hasIntegratedWork && isCanonicalTaxParticipant(participant))
    : participants.filter(participant => !isMixedMedicareAuthorityParticipant(participant));
  const externalParticipants = new Set(additional.filter(participant =>
    !isOwnedHouseholdCallbackParticipant(participant) && !isDomainMechanicsParticipant(participant)));
  const attempt = Object.freeze({ hasExternalParticipants: externalParticipants.size > 0, runContext });
  const withWriter = <T extends { readonly state: AuthoritativeState }>(opening: AuthoritativeState, period: Period, execute: (state: AuthoritativeState) => T): T => {
    if (medicare === undefined) return execute(opening);
    const fork = mixedExecutionFork(medicare, runContext, opening, period.start);
    try {
      const result = execute(fork.state);
      assertOrdinaryWorkPreservesMedicareArchive(opening, result.state);
      return result;
    } finally { fork.revoke(); }
  };
  if (overlap) retainMedicareRelease(overlap.verifyWages);
  let primitiveState = createPrimitiveRuntimeStateStore(
    compiled.reconciledPrimitiveState,
  );
  assertPrimitiveRuntimeStateConsistent(primitiveState, state);
  const requestedHorizon = Object.freeze({
    start: runContext.simulationStart,
    end: runContext.simulationEnd,
  });
  const preparePeriod = (
    period: Period,
    opening: AuthoritativeState,
    openingPrimitiveState: PrimitiveRuntimeStateStore,
  ) => {
    for (const participant of participants) assertFsaCashFactoryIdentity(participant);
    const cash =
      compiled.cashFlowInput === undefined
        ? undefined
        : prepareVerticalSlice2Period(
            runContext,
            compiled.cashFlowInput,
            period,
            opening,
            openingPrimitiveState,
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
          );
    performance.counters({
      referenceCashPreparations: Number(cash !== undefined),
      referenceInvestmentPreparations: Number(investments !== undefined),
      referenceLiabilityPreparations: Number(liabilities !== undefined),
    });
    const builtins = [...(cash?.descriptors ?? []), ...(investments?.descriptors ?? []), ...(liabilities?.descriptors ?? [])];
    overlap?.checkExpenses(cash?.occurrences ?? []);
    overlap?.verifyWages(period);
    const mixed = medicare && prepareMixedMedicareOperations(medicare, runContext, period, "detail",
      participants.some(participant => isMixedMedicareAuthorityParticipant(participant) && (participant.economicInputs as { requiresModelSource?: true }).requiresModelSource === true));
    const work = [...builtins, ...(mixed?.operations.map(operation => operation.descriptor) ?? [])];
    const expenses = new Map(cash?.occurrences.map(occurrence => [occurrence.descriptor, occurrence.streamId]));
    const expenseFor = (descriptor: HouseholdWorkDescriptor) => {
      const stream = compiled.cashFlowInput?.expenses.find(item => item.id === expenses.get(descriptor));
      return stream === undefined ? undefined : { stream, householdId: compiled.cashFlowInput!.householdId };
    };
    const periodContext = Object.freeze({ ...runContext, simulationStart: period.start, simulationEnd: period.end });
    const extensions = new Map(mixed?.operations.map(operation => [operation.descriptor.id, operation]));
    const preparationOrder = hasBenefitWork ? [...additional.filter(participant => !isCanonicalTaxParticipant(participant)),
      ...additional.filter(isCanonicalTaxParticipant)] : additional;
    for (const participant of preparationOrder) {
      const external = externalParticipants.has(participant);
      if (external) {
        observeExternalHistory(investmentOpening);
        observeCommittedDebt();
        observeActiveDebt?.();
      }
      const input = { state: cloneAuthoritativeState(investmentOpening), primitiveState: createPrimitiveRuntimeStateStore(investmentPrimitiveOpening),
        runtime: operationRuntime(opening) };
      const release = external ? undefined : bindParticipantInput(input, attempt, expenseFor);
      try {
        const prepare = () => participant.prepare(ownsRunBoundLifecycleCash(participant) ? runContext : periodContext, period, input,
          hasBenefitWork && isCanonicalTaxParticipant(participant) ? [...work, ...[...extensions.values()].map(operation => operation.descriptor).filter(descriptor =>
            descriptor.operationClass === "pension:payment" || descriptor.operationClass === "cash_flow:ssa_medicare" ||
            descriptor.operationClass === "fixed_income:occurrence" || descriptor.operationClass === "retirement:ordinary_distribution" ||
            isRunBoundLifecycleCashOperation(descriptor.operationClass))] : work, "detail");
        const prepared = external ? withoutDebtObservationCapture(prepare) : prepare();
        if (prepared.id !== participant.id) throw new Error("HOUSEHOLD_PARTICIPANT_MISMATCH");
        assertHouseholdFixedIncomeOperationOwner(participant, prepared);
        for (const operation of prepared.operations) {
          if (extensions.has(operation.descriptor.id)) throw new Error("HOUSEHOLD_WORK_PLAN_INVALID: duplicate operation");
          extensions.set(operation.descriptor.id, { ...operation, execute: (opening: OperationState, statuses: Map<string, string>) => {
            if (external) {
              observeExternalHistory(opening.state);
              observeCommittedDebt();
              observeActiveDebt?.();
            }
            const execute = () => withWriter(opening.state, period, state => operation.execute({ ...opening, state }, statuses));
            const result = external ? withoutDebtObservationCapture(execute) : execute();
            if (external) observeActiveDebt?.();
            if (external && observeBenefits) observeExternalHistory(result.state);
            assertIssuerCardMinimumOwner(participant, result.facts);
            return result;
          } });
        }
      } finally { release?.(); }
      if (external && (observeBoundDebt || observeBenefits)) {
        observeActiveDebt?.();
        observeCommittedDebt();
        observeExternalHistory(investmentOpening);
      }
    }
    const descriptors = Object.freeze([...(hasHealthWork ? builtins.map(withFsaPayrollPredecessor) : builtins),
      ...[...extensions.values()].map(operation => operation.descriptor)]);
    if (medicare) assertMixedMedicareCashContention(descriptors);
    return Object.freeze({
      cash,
      investments,
      liabilities,
      descriptors, extensions, expenseFor,
    });
  };
  // The executable inputs and the prepared descriptors are fingerprinted as
  // part of the run. Preparation is state-sensitive, so it belongs inside the
  // period transaction and must never fail before rollback is established.
  let runDescriptors: readonly HouseholdWorkDescriptor[] = [];
  const firstDebtObservations = observeBoundDebt ? createDebtPeriodObservations() : undefined;
  let firstPrepared: ReturnType<typeof preparePeriod> | undefined;
  let firstPreparationError: ValidationError | undefined;
  try {
    observeActiveDebt = firstDebtObservations?.recheck;
    if (periods[0] !== undefined) {
      const prepare = () => performance.measure("engine.prepare", () => preparePeriod(periods[0]!, state, primitiveState));
      const prepared = firstDebtObservations === undefined ? prepare() : firstDebtObservations.capture(prepare);
      runDescriptors = prepared.descriptors;
      if (observeBoundDebt) firstPrepared = prepared;
    }
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    if (observeBoundDebt) firstPreparationError = error;
  } finally {
    observeActiveDebt = undefined;
  }
  const byId = <T extends { readonly id: string }>(
    items: readonly T[] | undefined,
  ): readonly T[] =>
    Object.freeze(
      [...(items ?? [])].sort((left, right) => left.id.localeCompare(right.id)),
    );
  const canonicalInputs = {
    cashFlowInput:
      compiled.cashFlowInput === undefined
        ? undefined
        : modeledIncomeFingerprintInput({
            ...compiled.cashFlowInput,
            incomes: byId(compiled.cashFlowInput.incomes),
            expenses: byId(compiled.cashFlowInput.expenses),
            events: byId(compiled.cashFlowInput.events),
          }),
    investmentInput:
      compiled.investmentInput === undefined
        ? undefined
        : {
            ...compiled.investmentInput,
            transfers: byId(compiled.investmentInput.transfers),
            purchases: byId(compiled.investmentInput.purchases),
            fees: byId(compiled.investmentInput.fees),
            returns: [...compiled.investmentInput.returns].sort((left, right) =>
              left.targetPositionId.localeCompare(right.targetPositionId),
            ),
          },
    liabilityInput:
      compiled.liabilityInput === undefined
        ? undefined
        : {
            ...compiled.liabilityInput,
            loans: [...compiled.liabilityInput.loans]
              .sort((left, right) => left.id.localeCompare(right.id))
              .map((loan) => ({
                ...loan,
                extraPrincipalPayments: byId(loan.extraPrincipalPayments),
              })),
          },
    scenarioBindings: compiled.scenarioBindings,
    standaloneAssets: compiled.standaloneAssets ?? [],
    ...(hasIntegratedWork && compiled.nonInvestmentPositionIds !== undefined ? { nonInvestmentPositionIds: compiled.nonInvestmentPositionIds } : {}),
  };
  const fingerprint = createInputFingerprint({
    runContext,
    openingState: state,
    primitiveState,
    model: canonicalInputs,
    executionPlan: {
      months: compiled.executionMonths,
      descriptors: [...runDescriptors].sort((left, right) =>
        canonicalSerialize(left).localeCompare(canonicalSerialize(right)),
      ),
      contentionPolicy: compiled.contentionPolicy,
      ...((medicare || hasIntegratedWork && participants.length > 0) ?
        { participants: participants.map(({ id, version, economicInputs }) => ({ id, version, economicInputs })) } : {}),
      ...(medicare?.inheritedScopeReferences.length ? { inheritedMedicareScopes: medicare.inheritedScopeReferences } : {}),
    },
  });
  const runMetadata = createRunMetadata(runContext, fingerprint);
  const committed: HouseholdProjectionPeriodResult[] = [];
  const diagnostics: ValidationIssue[] = [];
  let outputCapabilities: TaxOutputCapabilities | undefined;
  const mergeOutputCapabilities = createOutputCapabilityMerger(performance);
  for (const period of periods)
    try {
      if (period === periods[0] && firstPreparationError) throw firstPreparationError;
      const observations = period === periods[0] ? firstDebtObservations : observeBoundDebt ? createDebtPeriodObservations() : undefined;
      observeActiveDebt = observations?.recheck;
      let candidateState = performance.measure("engine.period_fork", () => {
        performance.counters({ referenceMonthForks: 1 });
        return cloneAuthoritativeState(state);
      });
      if (hasIntegratedWork) restoreOperationRuntime(candidateState, operationRuntime(state));
      let candidatePrimitiveState =
        createPrimitiveRuntimeStateStore(primitiveState);
      let liability: VerticalSlice4PeriodResult | undefined;
      const cashPeriods: VerticalSlice2PeriodResult[] = [];
      const investmentPeriods: HouseholdInvestmentOperationResult[] = [];
      const liabilityPeriods: VerticalSlice4PeriodResult[] = [];
      const extraPrincipalTransactions: AccountingTransaction[] = [];
      const extraPrincipalTraceRefs: CalculationTraceRef[] = [];
      const extensionFacts: HouseholdOperationFacts[] = [];
      const prepare = () => performance.measure("engine.prepare", () => preparePeriod(
        period,
        candidateState,
        candidatePrimitiveState,
      ));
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
        speculativeLoans?: ReadonlySet<string>,
      ): InstantExecution => {
        let nextState = performance.measure("engine.period_fork", () => {
          performance.counters({ referenceInstantForks: 1 });
          return cloneAuthoritativeState(opening);
        });
        let runtime = operationRuntime(opening);
        let nextPrimitiveState = createPrimitiveRuntimeStateStore(
          openingPrimitiveState,
        );
        const cashResults: VerticalSlice2PeriodResult[] = [];
        const investmentResults: HouseholdInvestmentOperationResult[] = [];
        const liabilityResults: VerticalSlice4PeriodResult[] = [];
        const extraPrincipalTransactions: AccountingTransaction[] = [];
        const extraPrincipalTraceRefs: CalculationTraceRef[] = [];
        const extensionFacts: HouseholdOperationFacts[] = [];
        const periodContext = Object.freeze({
          ...runContext,
          simulationStart: period.start,
          simulationEnd: period.end,
        });
        const requiredStatuses = new Map<string, string>();
        const debitDenials = new Map<string, string>();
        const observe = (descriptor: HouseholdWorkDescriptor, facts: HouseholdOperationFacts) => {
          for (const participant of additional) {
            if (!participant.observe) continue;
            const external = externalParticipants.has(participant);
            if (external) {
              observeExternalHistory(nextState);
              observeCommittedDebt();
              observeActiveDebt?.();
            }
            const observation = { postingProofs: nextState.d2PostedTransactions, context: runContext };
            const release = external ? undefined : bindParticipantInput(observation, attempt, prepared.expenseFor);
            try {
              const observe = () => participant.observe!(descriptor, facts, runtime, observation);
              runtime = external ? withoutDebtObservationCapture(observe) : observe();
            }
            finally { release?.(); }
            if (external) observeActiveDebt?.();
            if (external && observeBenefits) observeExternalHistory(nextState);
          }
          if (hasIntegratedWork) restoreOperationRuntime(nextState, runtime);
        };
        for (const descriptor of order) {
          if (debitDenials.size > 0 && [...debitDenials.keys()].some(id => reaches(scheduled.value.dependencies, id, descriptor.id))) continue;
          const extension = prepared.extensions.get(descriptor.id);
          if (extension !== undefined) {
            const execute = () => extension.execute({ state: nextState, primitiveState: nextPrimitiveState, runtime }, requiredStatuses);
            const result = observations === undefined ? execute() : observations.compare(execute);
            nextState = result.state;
            nextPrimitiveState = result.primitiveState;
            runtime = result.runtime ?? runtime;
            extensionFacts.push(result.facts);
            if (result.facts.cash) cashResults.push(result.facts.cash);
            extraPrincipalTransactions.push(...(result.facts.transactions ?? []));
            extraPrincipalTraceRefs.push(...(result.facts.traceRefs ?? []));
            observe(descriptor, result.facts);
            continue;
          }
          const occurrence = prepared.cash?.occurrences.find(
            (item) => item.descriptor.id === descriptor.id,
          );
          if (occurrence !== undefined) {
            performance.counters({ referenceCashExecutions: 1 });
            const result = withWriter(nextState, period, state => executePreparedVerticalSlice2Occurrence(
              prepared.cash!,
              occurrence,
              state,
              nextPrimitiveState,
              compiled.cashFlowInput!,
              runContext,
            ));
            nextState = result.state;
            nextPrimitiveState = result.primitiveState;
            cashResults.push(result.period);
            observe(descriptor, { cash: result.period });
            continue;
          }
          const investment = prepared.investments?.operations.find(
            (item) => item.descriptor.id === descriptor.id,
          );
          if (investment !== undefined) {
            performance.counters({ referenceInvestmentExecutions: 1 });
            const result = withWriter(nextState, period, state => executePreparedVerticalSlice3Operation(
              prepared.investments!,
              investment,
              state,
              nextPrimitiveState,
              compiled.investmentInput!,
              periodContext,
            ));
            nextState = result.state;
            nextPrimitiveState = result.primitiveState;
            investmentResults.push(Object.freeze({
              transactions: result.transactions,
              contributionPrincipal: result.contributionPrincipal,
              fees: result.fees,
              unrealizedGain: result.unrealizedGain,
              traceRefs: mergeTraceRefs(result.effects.flatMap((effect) => effect.traceRefs ?? [])) ?? Object.freeze([]),
            }));
            observe(descriptor, { investment: investmentResults.at(-1)! });
            continue;
          }
          const liability = prepared.liabilities?.operations.find(
            (item) => item.descriptor.id === descriptor.id,
          );
          if (liability !== undefined) {
            if (liability.kind === "extra_principal") {
              const required = prepared.liabilities!.operations.find(
                (item) =>
                  item.kind === "required_service" &&
                  item.loan.id === liability.loan.id &&
                  item.scheduledAt === liability.scheduledAt,
              );
              if (
                required !== undefined &&
                requiredStatuses.get(required.descriptor.id) !==
                  "fully_satisfied"
              )
                continue;
            }
            performance.counters({ referenceLiabilityExecutions: 1 });
            let result;
            try {
              result = compareOriginals(() => withWriter(nextState, period, state => executePreparedVerticalSlice4Operation(
                prepared.liabilities!, liability, state, nextPrimitiveState, compiled.liabilityInput!, periodContext,
              )));
            } catch (error) {
              const denial = speculativeLoans?.has(descriptor.id) ? fixedLoanDebitDenial(error) : undefined;
              if (denial === undefined) throw error;
              debitDenials.set(descriptor.id, denial);
              continue;
            }
            nextState = result.state;
            nextPrimitiveState = result.primitiveState;
            if (
              liability.kind === "required_service" &&
              result.period !== undefined
            ) {
              const liabilityResult = result.period.liabilities[0];
              if (liabilityResult !== undefined)
                requiredStatuses.set(
                  descriptor.id,
                  liabilityResult.scheduledFundingStatus,
                );
              liabilityResults.push(result.period);
            }
            if (liability.kind === "extra_principal") {
              // The settlement has already mutated authoritative state. The
              // reference must retain its very same cash-backed transaction
              // and lineage, not synthesize another payment or drop evidence.
              extraPrincipalTransactions.push(...result.transactions);
              extraPrincipalTraceRefs.push(...result.traceRefs);
            }
            observe(descriptor, result.period === undefined ? { transactions: result.transactions, traceRefs: result.traceRefs }
              : { liability: result.period });
          }
        }
        return Object.freeze({
          state: nextState,
          primitiveState: nextPrimitiveState,
          cashPeriods: Object.freeze(cashResults),
          investmentPeriods: Object.freeze(investmentResults),
          liabilityPeriods: Object.freeze(liabilityResults), debitDenials,
          extraPrincipalTransactions: Object.freeze(extraPrincipalTransactions),
          extraPrincipalTraceRefs: Object.freeze(extraPrincipalTraceRefs),
          extensionFacts: Object.freeze(extensionFacts),
        });
      };
      const allAt = performance.measure("engine.schedule_contention", () => [
        ...new Set(
          scheduled.value.descriptors.map((item) => item.sequencingInstant),
        ),
      ].sort());
      const periodTraceRefs: CalculationTraceRef[] = performance.measure("engine.trace_result", () => [
        ...(prepared.cash?.traceRefs ?? []),
        ...(prepared.investments?.traceRefs ?? []),
        ...(prepared.liabilities?.traceRefs ?? []),
      ]);
      const mergeEventIdentities = (current: AuthoritativeState): void =>
        performance.measure("engine.period_fork", () => {
          const appended = appendEventPreparationIdentities(current, prepared.cash!);
          performance.counters({
            referenceEventIdentityMerges: 1,
            referenceEventOccurrenceIdentitiesAppended: appended,
          });
        });
      let eventRuntimeCommitted = prepared.cash === undefined;
      for (const at of allAt) {
        if (
          !eventRuntimeCommitted &&
          at >= prepared.cash!.primitiveStateFrontier
        ) {
          candidatePrimitiveState = createPrimitiveRuntimeStateStore(
            {
              ...candidatePrimitiveState,
              ...prepared.cash!.eventPrimitiveTransition,
            },
          );
          if (medicare) {
            const runtime = operationRuntime(candidateState);
            candidateState = cloneAuthoritativeState(candidateState);
            restoreOperationRuntime(candidateState, runtime);
          }
          mergeEventIdentities(candidateState);
          eventRuntimeCommitted = true;
        }
        const sameInstant = scheduled.value.descriptors.filter(
          (item) => item.sequencingInstant === at,
        );
        const explicitEdges = scheduled.value.dependencies.map((edge) => ({
          before: edge.before,
          after: edge.after,
        }));
        assertConsumerDebtContention(sameInstant, (before, after) => reaches(explicitEdges, before, after));
        const contenders = sameInstant.filter((item) =>
          sameInstant.some(
            (other) =>
              item.id !== other.id &&
              hasSharedConsumedResource(item, other) &&
              !reaches(explicitEdges, item.id, other.id) &&
              !reaches(explicitEdges, other.id, item.id),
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
                    sameInstant.find((candidate) => candidate.id === id)!,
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
          const candidates = performance.measure("engine.schedule_contention", () => linearizations(group, groupEdges));
          const includesFixedIncome = group.some(item => item.operationClass === "fixed_income:occurrence");
          const sourced = new Set(prepared.liabilities?.operations.filter(operation => operation.loan.originalSource !== undefined &&
            group.some(item => item.id === operation.descriptor.id)).map(operation => operation.descriptor.id));
          const previewSignature = (preview: InstantExecution) => preview.debitDenials.size === 0 && medicare === undefined && !hasHealthWork && !hasBenefitWork && !hasDomainWork && !hasWorkplacePayroll ? outcomeSignature(preview) :
            canonicalSerialize({ denials: [...preview.debitDenials].sort(), outcome: outcomeSignature(preview, includesFixedIncome),
              ...(hasIntegratedWork ? { runtime: operationRuntime(preview.state), extensionFacts: includesFixedIncome
                ? fixedIncomeExtensionSignature(preview.extensionFacts) : preview.extensionFacts } : {}) });
          const remainder = sameInstant.filter(item => !group.some(member => member.id === item.id))
            .sort((left, right) => left.id.localeCompare(right.id));
          // Policy-constrained orders are a subset of the independently
          // enumerated orders at this exact opening. Private native previews
          // need only run once per order. External participant callbacks and
          // the final selected execution retain their independent observations.
          const previewSignatures = includesFixedIncome && externalParticipants.size === 0 ? new Map<string, string>() : undefined;
          const comparePreviews = (orders: readonly (readonly HouseholdWorkDescriptor[])[]) =>
            performance.measure("engine.schedule_contention", () => {
              const signatures = new Set<string>();
              for (const order of orders) {
                const key = previewSignatures === undefined ? undefined : canonicalSerialize(order.map(item => item.id));
                let signature = key === undefined ? undefined : previewSignatures!.get(key);
                if (signature === undefined) {
                  const preview = executeAt(at, [...order, ...remainder], candidateState, candidatePrimitiveState, sourced);
                  signature = previewSignature(preview);
                  performance.counters({ referenceContentionPreviews: 1, referenceOutcomeSignatures: 1 });
                  if (key !== undefined) previewSignatures!.set(key, signature);
                }
                signatures.add(signature);
              }
              return signatures;
            });
          const signatures = comparePreviews(candidates);
          if (signatures.size > 1) {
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
            const unchangedPolicy = previewSignatures !== undefined && policyEdges.every(edge => edgeExists(groupEdges, edge.before, edge.after));
            const constrained = unchangedPolicy ? candidates : performance.measure("engine.schedule_contention", () => linearizations(group, [
              ...groupEdges,
              ...policyEdges,
            ]));
            if (constrained.length === 0)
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
            const constrainedSignatures = unchangedPolicy ? signatures : comparePreviews(constrained);
            if (
              policy === undefined ||
              constrainedSignatures.size > 1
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
            periodTraceRefs.push(contentionTrace(policy!, at));
            const chosen = constrained[0]!;
            for (let index = 0; index < chosen.length - 1; index += 1)
              resolvedEdges.push({
                before: chosen[index]!.id,
                after: chosen[index + 1]!.id,
              });
          }
        }
        // The final execution used only the lexical first complete order.
        // Contention previews above still compare every admissible outcome.
        const finalOrder = performance.measure("engine.schedule_contention", () => {
          performance.counters({ referenceFinalOrderDescriptors: sameInstant.length });
          return firstReferenceDependencyOrder(sameInstant, resolvedEdges);
        });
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
        extraPrincipalTransactions.push(...executed.extraPrincipalTransactions);
        extraPrincipalTraceRefs.push(...executed.extraPrincipalTraceRefs);
        extensionFacts.push(...executed.extensionFacts);
        liability = liabilityPeriods[liabilityPeriods.length - 1];
      }
      if (!eventRuntimeCommitted) {
        candidatePrimitiveState = createPrimitiveRuntimeStateStore(
          {
            ...candidatePrimitiveState,
            ...prepared.cash!.eventPrimitiveTransition,
          },
        );
        if (medicare) {
          const runtime = operationRuntime(candidateState);
          candidateState = cloneAuthoritativeState(candidateState);
          restoreOperationRuntime(candidateState, runtime);
        }
        mergeEventIdentities(candidateState);
      }
      performance.measure("engine.trace_result", () => {
      if (liabilityPeriods.length > 0) {
        const zero = Money.zero(runContext.baseCurrency);
        const rawLiabilities = liabilityPeriods.flatMap(
          (item) => item.liabilities,
        );
        const consolidatedLiabilities = rawLiabilities.map((item, index) => {
          const lastForLoan =
            rawLiabilities
              .map((candidate, candidateIndex) =>
                candidate.loanId === item.loanId ? candidateIndex : -1,
              )
              .filter((candidateIndex) => candidateIndex >= 0)
              .pop() === index;
          if (!lastForLoan || compiled.liabilityInput === undefined)
            return item;
          const loan = compiled.liabilityInput.loans.find(
            (candidate) => candidate.id === item.loanId,
          );
          if (loan === undefined) return item;
          const opening =
            state.liabilities[loan.principalLiabilityId]?.balance ?? zero;
          const closing =
            candidateState.liabilities[loan.principalLiabilityId]?.balance ??
            zero;
          const extraPaid = opening
            .minus(closing)
            .minus(
              rawLiabilities
                .filter((candidate) => candidate.loanId === item.loanId)
                .reduce(
                  (total, candidate) =>
                    total.plus(candidate.scheduledPrincipalPaid),
                  zero,
                ),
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
        const principalIds = new Set(
          compiled.liabilityInput?.loans.map(
            (loan) => loan.principalLiabilityId,
          ) ?? [],
        );
        const interestIds = new Set(
          compiled.liabilityInput?.loans.map(
            (loan) => loan.interestPayableLiabilityId,
          ) ?? [],
        );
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
        performance.counters({ referenceCommitValidations: 1 });
        validateAuthoritativeState(candidateState);
        assertAuthoritativeStateCurrency(candidateState, runContext.baseCurrency);
        assertPrimitiveRuntimeStateConsistent(candidatePrimitiveState, candidateState);
      });
      const transactions = performance.measure("engine.trace_result", () => Object.freeze(
        [
          ...cashPeriods.flatMap((item) => item.transactions),
          ...investmentPeriods.flatMap((item) => item.transactions),
          ...liabilityPeriods.flatMap((item) => item.transactions),
          ...extraPrincipalTransactions,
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
      const metrics = performance.measure("engine.statements_metrics", () => hasIntegratedWork ? householdExecutionMetrics(candidateState, runContext.baseCurrency, compiled) : deriveHouseholdClosingMetrics(
        candidateState,
        runContext.baseCurrency,
        compiled.standaloneAssets,
      ));
      const periodCapabilities = hasIntegratedWork ? mergeOutputCapabilities([outputCapabilities,
        ...extensionFacts.map(fact => fact.outputCapabilities)]) : undefined;
      const periodResult: HouseholdProjectionPeriodResult = performance.measure("engine.trace_result", () => {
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
      return Object.freeze({
        ...(periodCapabilities === undefined ? {} : { outputCapabilities: periodCapabilities }),
        period: Object.freeze({ ...period }),
        statements,
        cash: metrics.cash,
        investmentValue: metrics.investmentValue,
        assets: metrics.totalAssets,
        liabilities: metrics.totalLiabilities,
        ...revolvingDebtBalances(compiled, candidateState),
        ...issuerCardMinimumEvidence(extensionFacts),
        netWorth: metrics.netWorth,
        transactions,
        constraintOutcomes: Object.freeze([
          ...cashPeriods.flatMap((item) => item.constraintOutcomes),
          ...liabilityPeriods.flatMap((item) => item.constraintOutcomes),
          ...extensionFacts.flatMap(fact => fact.constraintOutcomes ?? []),
        ]),
        liquidityShortfalls: Object.freeze([
          ...cashPeriods.flatMap((item) => item.liquidityShortfalls),
          ...liabilityPeriods.flatMap((item) => item.liquidityShortfalls),
          ...extensionFacts.flatMap(fact => fact.liquidityShortfalls ?? []),
        ]),
        traceRefs:
          mergeTraceRefs(
            periodTraceRefs,
            ...cashPeriods.map((item) => item.traceRefs),
            ...investmentPeriods.map((item) => item.traceRefs),
            ...liabilityPeriods.map((item) => item.traceRefs),
            extraPrincipalTraceRefs,
            ...(observeBoundDebt || hasHealthWork || hasBenefitWork || hasDomainWork || hasWorkplacePayroll ? extensionFacts.map(fact => fact.traceRefs) : []),
          ) ?? Object.freeze([]),
        ...(cashFlow === undefined ? {} : { cashFlow }),
        ...(investments === undefined ? {} : { investments }),
        ...(liability === undefined ? {} : { liability }),
      });
      });
      overlap?.verifyWages(period);
      observations?.recheck();
      verifyCommittedPremiums(candidateState, period);
      observeFsaCashRunSources(participants, runContext, period, candidateState);
      medicare?.advance(state, candidateState, period);
      outputCapabilities = periodCapabilities;
      diagnostics.push(
        ...(prepared.cash?.diagnostics ?? []),
        ...cashPeriods.flatMap((item) => item.diagnostics),
        ...liabilityPeriods.flatMap((item) => item.diagnostics),
        ...extensionFacts.flatMap(fact => fact.diagnostics ?? []),
      );
      state = candidateState;
      if (observations) committedDebtChecks.push(observations.recheck);
      primitiveState = candidatePrimitiveState;
      committed.push(periodResult);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      diagnostics.push(...error.issues);
      return performance.measure("engine.trace_result", () => Object.freeze({
        status: "incomplete",
        ...(outputCapabilities === undefined ? {} : { outputCapabilities }),
        runMetadata,
        requestedHorizon,
        stoppedAt: period.start,
        ...(committed.length === 0
          ? {}
          : { reachedThrough: committed[committed.length - 1]!.period.end }),
        // Execution ancestry is run-local. A public result must cross cold
        // opening validation when it is resubmitted to another run.
        state: materializeClosingState(),
        primitiveState,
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
    reachedThrough: requestedHorizon.end,
    state: materializeClosingState(),
    primitiveState,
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
  let result: CompiledHouseholdProjectionRunResult;
  let verifyMedicareRelease: (() => void) | undefined;
  let verifyConsumerDebtRelease: (() => void) | undefined;
  let closingState: AuthoritativeState | undefined;
  try {
    result = runCompiledHouseholdProjectionInternal(request, performance, verify => { verifyMedicareRelease = verify; },
      state => { closingState = state; }, verify => { verifyConsumerDebtRelease = verify; });
  } finally {
    performance.finish();
  }
  verifyMedicareRelease?.();
  verifyConsumerDebtRelease?.();
  observeFsaCashRunSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext);
  observeHouseholdPensionSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext);
  observeHouseholdFixedIncomeSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext, closingState ?? result.state);
  observeSsaNonpaymentSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext);
  // After telemetry, release the actual indexed journal that produced the
  // public copy. Rebuilding its structural proof indexes would cold-import
  // the same transactions before making the independent outward reads.
  observeAuthoritativeSourceHistory(closingState ?? result.state, request.runContext);
  if (!verifyMedicareRelease) qualifyHouseholdMedicareRunScope(request.runContext, [], request.compiled.cashFlowInput?.householdId).verify();
  observeLifecycleCashSources([...(request.compiled.participants ?? []), ...(request.participants ?? [])], request.runContext);
  return result;
};
