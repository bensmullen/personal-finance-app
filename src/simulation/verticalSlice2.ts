import { evidenceBuffer, type SummaryOperationSink } from "./r3/summarySink.js";
import {
  accountingTransactionId,
  createAccountingLeg,
  createAccountingTransaction,
  type AccountingLegDraft,
  type AccountingTransaction,
} from "../accounting/index.js";
import { ValidationError, failValidation, issueCodes, type ValidationIssue } from "../diagnostics/index.js";
import type { ConstraintOutcome, FundingPolicy, LiquidityShortfall } from "../funding/index.js";
import { domainId, generatedOccurrenceKey, type DomainId, type GeneratedOccurrenceKey } from "../identity/index.js";
import { calculationTraceId, calculationTraceRef, freezeTraceRefs, mergeTraceRefs, type CalculationTraceRef } from "../lineage/index.js";
import { createFactProvenance, type ModelGeneratedFactProvenance } from "../model/provenance.js";
import { evaluatePrimitive, primitiveEvaluationContext, type PrimitivePeriodFlow } from "../primitives/index.js";
import {
  createSemanticEffect,
  recognitionId,
  semanticEffectId,
  type RecognitionFact,
  type SemanticEffect,
  type Settlement,
  type SettlementProposal,
} from "../semantics/index.js";
import {
  applyAccountingTransactionAtomically,
  applyHouseholdDomainTransactionAtomically,
  assertAuthoritativeStateCurrency,
  admitS4OpeningSources,
  cloneAuthoritativeState,
  createIndexedExecutionState,
  registerAuthoritativeIdentity,
  createIndexedRecognitionFact as createRecognitionFact,
  postRecurringExpense,
  activeAuthoritativeClaims,
  type AuthoritativeState,
} from "../state/index.js";
import {
  civilDate,
  subtractMilliseconds,
  utcCalendarMonthDifference,
  utcMonthDifference,
  utcMonthlyPeriods,
  type Instant,
  type Period,
} from "../time/index.js";
import {
  DecimalAmount,
  Money,
  RateBasis,
  RoundingPolicy,
  decimal,
  sumMoney,
  type Currency,
  type Rate,
} from "../values/index.js";
import {
  assertRunContext,
  canonicalSerialize,
  createInputFingerprint,
  createRunMetadata,
  type RunContext,
  type RunMetadata,
} from "./run.js";
import {
  createPrimitiveRuntimeStateStore,
  executePeriodWorkCandidate,
  type PeriodWorkCandidate,
  type PeriodWork,
  type PrimitiveRuntimeStateStore,
} from "./period.js";
import { markWorkplaceCapacityWork, type HouseholdWorkDescriptor } from "./intraperiodScheduler.js";
import { payrollContributionCandidate, type PayrollContributionAllocation } from "./payrollContributions.js";
import type { PayrollWithholdingElection, PayrollWithholdingEvidence } from "./tax/contracts.js";
import { qualifyHouseholdExpense, type HouseholdExpenseSourceRef } from "./d2/integration/householdBank/expenses.js";
import { assertIncomeSources, qualifyHouseholdWage, selectHouseholdWageOccurrence, wageStreamOriginal, type HouseholdWageSourceRef } from "./d2/integration/householdWages/index.js";
import { modeledIncomeFingerprintInput, modeledPayrollOccurrence, type ModeledPayrollReference } from "./d2/integration/householdWages/modeledPayroll.js";

export type HouseholdId = DomainId<"household">;
export type PersonId = DomainId<"person">;
export type AccountId = DomainId<"account">;
export type LiabilityId = DomainId<"liability">;
export type IncomeId = DomainId<"income">;
export type ExpenseId = DomainId<"expense">;
export type EventId = DomainId<"event">;
export type PrimitiveInstanceId = DomainId<"primitive-instance">;

export interface ScheduledCashFlowEvent {
  readonly id: EventId;
  readonly targetId: IncomeId | ExpenseId;
  readonly kind: "activation" | "termination";
  readonly effectiveAt: Instant;
  readonly sourceTraceRefs?: readonly CalculationTraceRef[];
}

interface MonthlyStreamBase<Id extends IncomeId | ExpenseId> {
  readonly id: Id;
  readonly ownerId: PersonId | HouseholdId;
  readonly baseMonthlyAmount: Money;
  readonly start: Instant;
  readonly end?: Instant;
  readonly recurrence: {
    readonly kind: "utc_monthly";
    readonly anchor: Instant;
    readonly invalidDayPolicy: "skip";
  };
  readonly activationEventId?: EventId;
  readonly terminationEventId?: EventId;
  readonly sourceTraceRefs?: readonly CalculationTraceRef[];
}

export interface RecurringIncomeStream extends MonthlyStreamBase<IncomeId> {
  readonly modeledMonthlyPay?: Readonly<Record<string, string>>;
  readonly householdWageSource?: HouseholdWageSourceRef;
  /** Exact employer-published transitions for a source-qualified salary. */
  readonly employmentEvents?: readonly ScheduledCashFlowEvent[];
  readonly modeledPayroll?: ModeledPayrollReference;
  readonly payrollTaxCreditAccountId?: AccountId;
  readonly payrollWithholding?: readonly PayrollWithholdingElection[];
  readonly payrollContributions?: readonly PayrollContributionAllocation[];
  readonly depositAccountId: AccountId;
  readonly growthRate: Rate;
  readonly growthBaseAt: Instant;
  readonly primitiveIds: {
    readonly growth: PrimitiveInstanceId;
    readonly recurrence: PrimitiveInstanceId;
    readonly activation?: PrimitiveInstanceId;
    readonly termination?: PrimitiveInstanceId;
  };
}

export interface RecurringExpenseStream extends MonthlyStreamBase<ExpenseId> {
  /** Opt-in independent economic original and household BANK route addresses. */
  readonly householdExpenseSource?: HouseholdExpenseSourceRef;
  /** Selected health runs archive unpaid originals as well as paid settlements. */
  readonly recognitionProof?: "household-domain-posting/v4";
  readonly paymentAccountId: AccountId;
  readonly payableLiabilityId: LiabilityId;
  readonly fundingPolicy: FundingPolicy;
  /** Required to break same-instant expense settlement competition deterministically. */
  readonly settlementPriority?: number;
  readonly inflationRate: Rate;
  readonly inflationBaseAt: Instant;
  readonly primitiveIds: {
    readonly indexGrowth: PrimitiveInstanceId;
    readonly inflationLink: PrimitiveInstanceId;
    readonly recurrence: PrimitiveInstanceId;
    readonly activation?: PrimitiveInstanceId;
    readonly termination?: PrimitiveInstanceId;
  };
}

export interface VerticalSlice2Input {
  readonly householdId: HouseholdId;
  readonly ownerId: PersonId;
  readonly cashAccountId: AccountId;
  readonly expensePayableLiabilityId: LiabilityId;
  readonly baseCurrency: Currency;
  readonly incomes: readonly RecurringIncomeStream[];
  readonly expenses: readonly RecurringExpenseStream[];
  readonly events: readonly ScheduledCashFlowEvent[];
  /** Required when income and expense compete at the same occurrence instant. */
  readonly sameInstantCashFlowOrder?: "income_before_expense" | "expense_before_income";
}

export interface VerticalSlice2RunInput {
  readonly runContext: RunContext;
  readonly openingState: AuthoritativeState;
  readonly input: VerticalSlice2Input;
  readonly months?: number;
  readonly primitiveState?: PrimitiveRuntimeStateStore;
}

export interface ProjectedCashFlowOccurrence {
  readonly streamId: IncomeId | ExpenseId;
  readonly occurrenceId: GeneratedOccurrenceKey;
  readonly scheduledAt: Instant;
  readonly amount: Money;
  readonly provenance: ModelGeneratedFactProvenance;
  readonly traceRefs: readonly CalculationTraceRef[];
}

export interface VerticalSlice2PeriodResult {
  readonly payrollWithholding?: readonly PayrollWithholdingEvidence[];
  readonly period: Period;
  readonly recurringIncomeRecognized: Money;
  readonly recurringExpenseRecognized: Money;
  readonly expenseCashSettlement: Money;
  readonly endingCash: Money;
  readonly outstandingExpenseObligations: Money;
  readonly incomeOccurrences: readonly ProjectedCashFlowOccurrence[];
  readonly expenseOccurrences: readonly ProjectedCashFlowOccurrence[];
  readonly recognitions: readonly RecognitionFact[];
  readonly settlementProposals: readonly SettlementProposal[];
  readonly settlements: readonly Settlement[];
  readonly effects: readonly SemanticEffect[];
  readonly transactions: readonly AccountingTransaction[];
  readonly constraintOutcomes: readonly ConstraintOutcome[];
  readonly liquidityShortfalls: readonly LiquidityShortfall[];
  readonly diagnostics: readonly ValidationIssue[];
  readonly traceRefs: readonly CalculationTraceRef[];
}

export interface VerticalSlice2RunResult {
  readonly status: "completed" | "incomplete";
  readonly runMetadata: RunMetadata;
  readonly requestedHorizon: Period;
  readonly reachedThrough?: Instant;
  readonly stoppedAt?: Instant;
  readonly state: AuthoritativeState;
  readonly primitiveState: PrimitiveRuntimeStateStore;
  readonly periods: readonly VerticalSlice2PeriodResult[];
  readonly diagnostics: readonly ValidationIssue[];
  readonly displayInputs: {
    readonly asOf: Instant;
    readonly dataCutoff: Instant;
    readonly generatedForecastFactKind: "model_generated";
  };
}

const invalidInput = (message: string, fieldPath: string, code: string = issueCodes.verticalSlice2InputInvalid): never => failValidation({
  severity: "error",
  code,
  message,
  entityType: "vertical_slice_2",
  fieldPath,
});

const trace = (value: string): CalculationTraceRef => calculationTraceRef(calculationTraceId(`vs2:${value}`));
const traces = (...values: string[]): readonly CalculationTraceRef[] => freezeTraceRefs(values.map(trace))!;
const postingPolicy = (currency: Currency): RoundingPolicy => RoundingPolicy.currency(currency.minorUnitScale, "half_up");
const postedMoney = (value: Money, currency: Currency): Money => new Money(value.amount.round(postingPolicy(currency)), currency);

const transaction = (
  id: string,
  date: Instant,
  type: string,
  legs: readonly AccountingLegDraft[],
  traceRefs: readonly CalculationTraceRef[],
): AccountingTransaction => createAccountingTransaction({
  id: accountingTransactionId(id),
  date,
  type,
  legs: legs.map((leg) => createAccountingLeg({ ...leg, traceRefs: leg.traceRefs ?? traceRefs })),
  traceRefs,
});

const allStableIds = (input: VerticalSlice2Input): readonly string[] => [
  input.householdId,
  input.ownerId,
  input.cashAccountId,
  input.expensePayableLiabilityId,
  ...input.events.flatMap((event) => [event.id]),
  ...input.incomes.flatMap((stream) => [stream.id, ...Object.values(stream.primitiveIds).filter((id): id is PrimitiveInstanceId => id !== undefined)]),
  ...input.expenses.flatMap((stream) => [stream.id, ...Object.values(stream.primitiveIds).filter((id): id is PrimitiveInstanceId => id !== undefined)]),
];

const validateInput = (request: VerticalSlice2RunInput, periods: readonly Period[], allowPartialHorizon = false): void => {
  const { input, openingState, runContext } = request;
  assertRunContext(runContext);
  if (!input.baseCurrency.equals(runContext.baseCurrency)) invalidInput("Slice base currency must match the run context", "input.baseCurrency");
  if (input.sameInstantCashFlowOrder !== undefined
    && input.sameInstantCashFlowOrder !== "income_before_expense"
    && input.sameInstantCashFlowOrder !== "expense_before_income") {
    invalidInput("sameInstantCashFlowOrder is invalid", "input.sameInstantCashFlowOrder");
  }
  assertAuthoritativeStateCurrency(openingState, input.baseCurrency);
  if (openingState.accounts[input.cashAccountId] === undefined) invalidInput("Required household cash account is missing", "input.cashAccountId");
  if (openingState.liabilities[input.expensePayableLiabilityId] === undefined) invalidInput("Required expense payable liability is missing", "input.expensePayableLiabilityId");
  if (!allowPartialHorizon && (periods[0]!.start !== runContext.simulationStart || periods[periods.length - 1]!.end !== runContext.simulationEnd)) {
    invalidInput("Monthly period plan must exactly cover the run horizon", "runContext.simulationEnd");
  }
  const ids = allStableIds(input);
  if (new Set(ids).size !== ids.length) invalidInput("Stable identities must be unique", "input", issueCodes.duplicateStableIdentity);
  const events = new Map(input.events.map((event) => [event.id, event]));
  for (const event of input.events) {
    if (event.effectiveAt < runContext.simulationStart) invalidInput("Past-effective VS2 events are unsupported in this milestone", `events.${event.id}.effectiveAt`, issueCodes.verticalSlice2EventReferenceInvalid);
  }
  const streams = [...input.incomes, ...input.expenses];
  for (const stream of streams) {
    if (!stream.baseMonthlyAmount.currency.equals(input.baseCurrency) || stream.baseMonthlyAmount.isNegative()) invalidInput(`Stream ${stream.id} amount is invalid`, `streams.${stream.id}.baseMonthlyAmount`);
    if ((stream.end !== undefined && stream.start >= stream.end) || stream.recurrence.kind !== "utc_monthly" || stream.recurrence.invalidDayPolicy !== "skip") invalidInput(`Stream ${stream.id} temporal configuration is invalid`, `streams.${stream.id}`);
    for (const [reference, expectedKind, primitiveId] of [
      [stream.activationEventId, "activation", stream.primitiveIds.activation],
      [stream.terminationEventId, "termination", stream.primitiveIds.termination],
    ] as const) {
      if (reference === undefined) {
        if (primitiveId !== undefined) invalidInput(`Stream ${stream.id} has an event primitive without an event`, `streams.${stream.id}.primitiveIds`);
        continue;
      }
      const event = events.get(reference);
      if (event === undefined || event.targetId !== stream.id || event.kind !== expectedKind || primitiveId === undefined) {
        invalidInput(`Stream ${stream.id} has an invalid ${expectedKind} event reference`, `streams.${stream.id}.${expectedKind}EventId`, issueCodes.verticalSlice2EventReferenceInvalid);
      }
    }
  }
  for (const income of input.incomes) {
    if (openingState.accounts[income.depositAccountId] === undefined) invalidInput(`Income ${income.id} deposit account is missing`, `incomes.${income.id}.depositAccountId`);
    if (income.growthRate.convention.basis !== RateBasis.EffectiveAnnual && income.growthRate.convention.basis !== RateBasis.Periodic) invalidInput(`Income ${income.id} growth basis is unsupported`, `incomes.${income.id}.growthRate`);
    if (income.growthRate.convention.basis === RateBasis.Periodic && (income.growthRate.convention.period.unit !== "calendar_month" || income.growthRate.convention.period.count.toString() !== "1")) invalidInput(`Income ${income.id} periodic growth must be exactly one calendar month`, `incomes.${income.id}.growthRate`, issueCodes.primitiveParametersInvalid);
    try { utcMonthDifference(income.growthBaseAt, income.recurrence.anchor); } catch { invalidInput(`Income ${income.id} growth base must align with its monthly recurrence`, `incomes.${income.id}.growthBaseAt`); }
  }
  for (const expense of input.expenses) {
    if (openingState.accounts[expense.paymentAccountId] === undefined) invalidInput(`Expense ${expense.id} payment account is missing`, `expenses.${expense.id}.paymentAccountId`);
    if (openingState.liabilities[expense.payableLiabilityId] === undefined) invalidInput(`Expense ${expense.id} payable target is missing`, `expenses.${expense.id}.payableLiabilityId`);
    if (expense.inflationRate.convention.basis !== RateBasis.EffectiveAnnual && expense.inflationRate.convention.basis !== RateBasis.Periodic) invalidInput(`Expense ${expense.id} inflation basis is unsupported`, `expenses.${expense.id}.inflationRate`);
    if (expense.inflationRate.convention.basis === RateBasis.Periodic && (expense.inflationRate.convention.period.unit !== "calendar_month" || expense.inflationRate.convention.period.count.toString() !== "1")) invalidInput(`Expense ${expense.id} periodic inflation must be exactly one calendar month`, `expenses.${expense.id}.inflationRate`, issueCodes.primitiveParametersInvalid);
    if (expense.settlementPriority !== undefined && (!Number.isSafeInteger(expense.settlementPriority) || expense.settlementPriority < 0)) invalidInput(`Expense ${expense.id} settlement priority must be a non-negative safe integer`, `expenses.${expense.id}.settlementPriority`);
    try { utcMonthDifference(expense.inflationBaseAt, expense.recurrence.anchor); } catch { invalidInput(`Expense ${expense.id} inflation base must align with its monthly recurrence`, `expenses.${expense.id}.inflationBaseAt`); }
    for (const source of expense.fundingPolicy.orderedSources) {
      if (openingState.accounts[source.accountId] === undefined) invalidInput(`Expense ${expense.id} funding source is missing`, `expenses.${expense.id}.fundingPolicy.orderedSources`);
    }
  }
}

const primitiveContext = (
  request: VerticalSlice2RunInput,
  targetId: IncomeId | ExpenseId,
  primitiveInstanceId: PrimitiveInstanceId,
  at: Instant,
  semanticEffectType: string,
  traceRefs: readonly CalculationTraceRef[],
) => primitiveEvaluationContext({
  period: { start: request.runContext.simulationStart, end: request.runContext.simulationEnd },
  evaluationInstant: at,
  scenarioId: request.runContext.scenarioId,
  primitiveInstanceId,
  economicTargetId: targetId,
  semanticEffectType,
  traceRefs,
});

const growthTimeBasis = (rate: Rate, months: number) => rate.convention.basis === RateBasis.Periodic
  ? { kind: "per_period" as const, periods: months }
  : {
      kind: "effective_annual" as const,
      yearFraction: { numerator: months, denominator: 12 },
      calculationRounding: new RoundingPolicy(18, "half_even"),
    };

const generatedProvenance = (
  primitiveInstanceId: PrimitiveInstanceId,
  at: Instant,
  occurrenceId: GeneratedOccurrenceKey,
): ModelGeneratedFactProvenance => createFactProvenance({
  factKind: "model_generated",
  sourceType: "model",
  sourceId: primitiveInstanceId,
  effectiveAt: at,
  generatedOccurrenceKey: occurrenceId,
}) as ModelGeneratedFactProvenance;

const eventFor = (input: VerticalSlice2Input, id: EventId | undefined): ScheduledCashFlowEvent | undefined =>
  id === undefined ? undefined : input.events.find((event) => event.id === id);

const eventWork = (
  request: VerticalSlice2RunInput,
  targetPeriod: Period,
): readonly PeriodWork[] => {
  const at = subtractMilliseconds(targetPeriod.end, 1);
  const work: PeriodWork[] = [];
  for (const stream of [...request.input.incomes, ...request.input.expenses].sort((a, b) => a.id.localeCompare(b.id))) {
    const activation = eventFor(request.input, stream.activationEventId);
    if (activation !== undefined) {
      const traceRefs = mergeTraceRefs(traces(`event:${activation.id}`, `event-activation:${stream.id}`), activation.sourceTraceRefs, stream.sourceTraceRefs)!;
      const { period: _period, ...context } = primitiveContext(request, stream.id, stream.primitiveIds.activation!, at, "event", traceRefs);
      work.push({
        id: `event:activation:${stream.id}`,
        kind: "primitive",
        request: {
          primitiveId: "P27",
          input: { eventId: activation.id },
          parameters: { effectiveAt: activation.effectiveAt, targetId: stream.id },
          context,
        },
      });
    }
    const termination = eventFor(request.input, stream.terminationEventId);
    if (termination !== undefined) {
      const traceRefs = mergeTraceRefs(traces(`event:${termination.id}`, `event-termination:${stream.id}`), termination.sourceTraceRefs, stream.sourceTraceRefs)!;
      const { period: _period, ...context } = primitiveContext(request, stream.id, stream.primitiveIds.termination!, at, "event", traceRefs);
      work.push({
        id: `event:termination:${stream.id}`,
        kind: "primitive",
        request: {
          primitiveId: "P30",
          input: { base: stream.baseMonthlyAmount, eventId: termination.id },
          parameters: { terminationAt: termination.effectiveAt, targetId: stream.id },
          context,
        },
      });
    }
  }
  return Object.freeze(work);
};

/** Uses only committed P27/P30 output, including their half-open edge state. */
const eventRuntimeAllows = (
  input: VerticalSlice2Input,
  stream: MonthlyStreamBase<IncomeId | ExpenseId>,
  outputs: ReadonlyMap<string, unknown>,
  at: Instant,
): { readonly allowed: boolean; readonly traceRefs: readonly CalculationTraceRef[] } => {
  const activation = stream.activationEventId === undefined ? undefined : outputs.get(`event:activation:${stream.id}`) as { active: boolean; activatedNow: boolean; effectiveAt: Instant } | undefined;
  const termination = stream.terminationEventId === undefined ? undefined : outputs.get(`event:termination:${stream.id}`) as { active: boolean; terminatedNow: boolean; terminationAt: Instant } | undefined;
  const activationAllowed = activation === undefined || (activation.active && (!activation.activatedNow || at >= activation.effectiveAt));
  const terminationAllowed = termination === undefined || (termination.active || (termination.terminatedNow && at < termination.terminationAt));
  return Object.freeze({
    allowed: activationAllowed && terminationAllowed,
    traceRefs: mergeTraceRefs(
      activationAllowed && activation !== undefined ? traces(`event:${stream.activationEventId}`, `event-activation:${stream.id}`) : undefined,
      termination === undefined ? undefined : traces(`event:${stream.terminationEventId}`, `event-termination:${stream.id}`),
      eventFor(input, stream.activationEventId)?.sourceTraceRefs,
      eventFor(input, stream.terminationEventId)?.sourceTraceRefs,
      stream.sourceTraceRefs,
    ) ?? Object.freeze([]),
  });
};

/**
 * The household scheduler sees only this serializable description.  The
 * occurrence's executable behavior stays in this module and is deliberately
 * not part of the descriptor or the household fingerprint.
 */
export interface PreparedVerticalSlice2Occurrence {
  readonly descriptor: HouseholdWorkDescriptor;
  readonly streamId: IncomeId | ExpenseId;
  readonly scheduledAt: Instant;
  readonly eventTraceRefs: readonly CalculationTraceRef[];
}

export interface PreparedVerticalSlice2Period {
  readonly period: Period;
  /** Candidate state after event/primitive preparation and before cash-flow work. */
  readonly state: AuthoritativeState;
  readonly primitiveState: PrimitiveRuntimeStateStore;
  /** Event runtime is precomputed for eligibility but commits only at this frontier. */
  readonly primitiveStateFrontier: Instant;
  /** Only P27/P30 entries authored by event preparation; safe to merge into shared runtime. */
  readonly eventPrimitiveTransition: PrimitiveRuntimeStateStore;
  readonly descriptors: readonly HouseholdWorkDescriptor[];
  readonly occurrences: readonly PreparedVerticalSlice2Occurrence[];
  readonly diagnostics: readonly ValidationIssue[];
  readonly traceRefs: readonly CalculationTraceRef[];
}

const preparedContexts = new WeakMap<PreparedVerticalSlice2Period, RunContext>();
const preparedIncomeSources = new WeakMap<PreparedVerticalSlice2Period, ReadonlyMap<string, {
  readonly reference: RecurringIncomeStream["modeledPayroll"];
  readonly signature: string;
}>>();

const householdDescriptor = (value: Omit<HouseholdWorkDescriptor, "dependsOn" | "traceRefs"> & { readonly dependsOn?: readonly string[] }): HouseholdWorkDescriptor =>
  Object.freeze({ ...value, dependsOn: Object.freeze([...(value.dependsOn ?? [])].sort()), traceRefs: Object.freeze([]) });

const occurrenceDescriptor = (
  context: RunContext,
  stream: RecurringIncomeStream | RecurringExpenseStream,
  scheduledAt: Instant,
  eventTraceRefs: readonly CalculationTraceRef[],
): PreparedVerticalSlice2Occurrence => {
  const income = "depositAccountId" in stream;
  const occurrenceIdentity = generatedOccurrenceKey({
    scenarioId: context.scenarioId,
    primitiveInstanceId: stream.primitiveIds.recurrence,
    scheduledAt,
    semanticEffectType: income ? "income-recognition" : "expense-recognition",
    economicTargetId: stream.id,
  });
  const descriptor = householdDescriptor({
    id: `${income ? "cash-income" : "cash-expense"}:${stream.id}:${occurrenceIdentity}`,
    domain: "cash_flow",
    operationClass: income ? "cash_income_settlement" : "cash_expense_settlement",
    sequencingInstant: scheduledAt,
    resourceAccesses: income
      ? [{ kind: "account_cash", accountId: stream.depositAccountId, mode: "produce" }]
      : stream.fundingPolicy.orderedSources.map((source) => ({ kind: "account_cash" as const, accountId: source.accountId, mode: "consume" as const })),
    primitiveInstanceId: stream.primitiveIds.recurrence,
    occurrenceIdentity,
  });
  return Object.freeze({ descriptor, streamId: stream.id, scheduledAt, eventTraceRefs });
};

const localOrderingIndexes = new WeakMap<VerticalSlice2Input, {
  readonly incomeIds: ReadonlySet<string>;
  readonly expenseById: ReadonlyMap<string, RecurringExpenseStream>;
  readonly retirementScopes: ReadonlyMap<string, readonly string[]>;
}>();
const payrollPriority = (stream: RecurringIncomeStream): number | undefined => stream.payrollContributions?.length ? Math.min(...stream.payrollContributions.map(item => item.priority)) : undefined;

const withLocalOrdering = (
  input: VerticalSlice2Input,
  occurrences: readonly PreparedVerticalSlice2Occurrence[],
): readonly PreparedVerticalSlice2Occurrence[] => {
  const byId = new Map(occurrences.map((item) => [item.descriptor.id, item]));
  const descriptors = new Map(occurrences.map((item) => [item.descriptor.id, item.descriptor]));
  let indexes = Object.isFrozen(input) ? localOrderingIndexes.get(input) : undefined;
  if (indexes === undefined) {
    indexes = { incomeIds: new Set(input.incomes.map(stream => String(stream.id))),
      expenseById: new Map(input.expenses.map(stream => [String(stream.id), stream])),
      retirementScopes: new Map(input.incomes.flatMap(stream => {
        const scopes = stream.payrollContributions?.flatMap(({ policy }) => policy.limits.filter(binding =>
          binding.kind === "401k_elective" || binding.kind === "401k_additions").map(binding => `person:${policy.personId}:${binding.bucketKey}`));
        return scopes?.length ? [[String(stream.id), scopes] as const] : [];
      })) };
    if (Object.isFrozen(input)) localOrderingIndexes.set(input, indexes);
  }
  const { incomeIds, expenseById, retirementScopes } = indexes;
  const groups = new Map<Instant, PreparedVerticalSlice2Occurrence[]>();
  for (const occurrence of occurrences) {
    const group = groups.get(occurrence.scheduledAt) ?? [];
    group.push(occurrence); groups.set(occurrence.scheduledAt, group);
  }
  for (const instantOccurrences of groups.values()) {
    const incomes = instantOccurrences.filter(item => incomeIds.has(item.streamId));
    const payrollIncomes = incomes.map(item => input.incomes.find(stream => stream.id === item.streamId)!).filter(stream => stream.payrollContributions?.length);
    if (payrollIncomes.length > 1 && new Set(payrollIncomes.map(payrollPriority)).size !== payrollIncomes.length) invalidInput("Same-instant payroll streams require distinct authored allocation priorities", "incomes.payrollContributions");
    const expenses = instantOccurrences.filter(item => expenseById.has(item.streamId));
    if (incomes.length > 0 && expenses.length > 0 && input.sameInstantCashFlowOrder === undefined) {
      invalidInput("Same-instant income and expense actions require an explicit cash-flow order", "input.sameInstantCashFlowOrder");
    }
    if (expenses.length > 1) {
      const priorities = expenses.map(item => expenseById.get(item.streamId)!.settlementPriority);
      if (priorities.some((priority) => priority === undefined) || new Set(priorities).size !== priorities.length) {
        invalidInput("Same-instant expense actions require distinct settlement priorities", "expenses");
      }
    }
    const ordered = [...instantOccurrences].sort((left, right) => {
      const leftIncome = incomeIds.has(left.streamId);
      const rightIncome = incomeIds.has(right.streamId);
      if (leftIncome !== rightIncome) {
        const incomeFirst = input.sameInstantCashFlowOrder === "income_before_expense";
        return leftIncome === incomeFirst ? -1 : 1;
      }
      if (!leftIncome && !rightIncome) {
        const leftPriority = expenseById.get(left.streamId)!.settlementPriority!;
        const rightPriority = expenseById.get(right.streamId)!.settlementPriority!;
        return leftPriority - rightPriority;
      }
      const leftPayroll = payrollPriority(input.incomes.find(stream => stream.id === left.streamId)!);
      const rightPayroll = payrollPriority(input.incomes.find(stream => stream.id === right.streamId)!);
      if (leftPayroll !== undefined && rightPayroll !== undefined) return leftPayroll - rightPayroll;
      return left.descriptor.id.localeCompare(right.descriptor.id);
    });
    for (let index = 1; index < ordered.length; index += 1) {
      const current = ordered[index]!;
      const previous = ordered[index - 1]!;
      const currentDescriptor = descriptors.get(current.descriptor.id)!;
      descriptors.set(current.descriptor.id, householdDescriptor({ ...currentDescriptor, dependsOn: [...currentDescriptor.dependsOn, previous.descriptor.id] }));
    }
  }
  return Object.freeze([...byId.values()].map(item => {
    const descriptor = descriptors.get(item.descriptor.id)!;
    const scopes = retirementScopes.get(item.streamId);
    if (scopes) markWorkplaceCapacityWork(descriptor, scopes.map(scope => `${scope}:${item.scheduledAt.slice(0, 4)}`));
    return Object.freeze({ ...item, descriptor });
  }));
};

/** Prepares only currently eligible VS2 occurrence work for one candidate period. */
export const prepareVerticalSlice2Period = (
  runContext: RunContext,
  input: VerticalSlice2Input,
  period: Period,
  currentState: AuthoritativeState,
  currentPrimitiveState: PrimitiveRuntimeStateStore,
  summary?: SummaryOperationSink,
): PreparedVerticalSlice2Period => {
  const request: VerticalSlice2RunInput = { runContext, openingState: currentState, input, months: 1, primitiveState: currentPrimitiveState };
  validateInput(request, [period], true);
  assertIncomeSources(input, currentState, runContext);
  const eventResult = executePeriodWorkCandidate({ period, runContext, openingState: currentState, primitiveState: currentPrimitiveState, work: eventWork(request, period) });
  const eventOutputs = new Map(eventResult.primitiveOutputs.map((output) => [output.workId, output.output]));
  const occurrences: PreparedVerticalSlice2Occurrence[] = [];
  // Prepared descriptor order is part of the run fingerprint: canonicalize it
  // before household scheduling, not only the eventual economic execution.
  const streams: readonly (RecurringIncomeStream | RecurringExpenseStream)[] = [...input.incomes, ...input.expenses].sort((a, b) => a.id.localeCompare(b.id));
  for (const stream of streams) {
    const scheduleTraces = mergeTraceRefs(traces(`${"depositAccountId" in stream ? "income" : "expense"}:${stream.id}:schedule`), stream.sourceTraceRefs)!;
    const scheduled = evaluatePrimitive({ primitiveId: "P03", input: { amount: stream.baseMonthlyAmount }, parameters: { schedule: stream.recurrence }, priorState: null, context: { ...primitiveContext(request, stream.id, stream.primitiveIds.recurrence, subtractMilliseconds(period.end, 1), "occurrence-preparation", scheduleTraces), period } });
    for (const candidate of scheduled.output.occurrences) {
      const temporal = evaluatePrimitive({ primitiveId: "P04", input: { value: candidate.value }, parameters: { start: stream.start, end: stream.end ?? runContext.simulationEnd }, priorState: null, context: primitiveContext(request, stream.id, stream.primitiveIds.recurrence, candidate.scheduledAt, "occurrence-eligibility", scheduleTraces) });
      const eligibility = eventRuntimeAllows(input, stream, eventOutputs, candidate.scheduledAt);
      if (temporal.output.active && eligibility.allowed)
        occurrences.push(occurrenceDescriptor(runContext, stream, candidate.scheduledAt, eligibility.traceRefs));
    }
  }
  const ordered = withLocalOrdering(input, occurrences);
  const eventPrimitiveTransition = createPrimitiveRuntimeStateStore(Object.fromEntries(eventResult.primitiveOutputs.filter((output) => output.primitiveId === "P27" || output.primitiveId === "P30").map((output) => [output.primitiveInstanceId, eventResult.primitiveState[output.primitiveInstanceId]!])));
  if (summary !== undefined) for (const output of eventResult.primitiveOutputs)
    if (output.effects.length > 0) summary.traces(output.traceRefs ?? []);
  const prepared = Object.freeze({ period: Object.freeze({ ...period }), state: eventResult.closingState, primitiveState: eventResult.primitiveState, primitiveStateFrontier: subtractMilliseconds(period.end, 1), eventPrimitiveTransition, descriptors: Object.freeze(ordered.map((item) => item.descriptor)), occurrences: ordered, diagnostics: Object.freeze([...eventResult.diagnostics]), traceRefs: summary !== undefined ? Object.freeze([]) : mergeTraceRefs(...eventResult.primitiveOutputs.filter((output) => output.effects.length > 0).map((output) => output.traceRefs)) ?? Object.freeze([]) });
  preparedContexts.set(prepared, Object.freeze({ ...runContext }));
  preparedIncomeSources.set(prepared, new Map(input.incomes.map(stream => [stream.id, {
    reference: stream.modeledPayroll,
    signature: canonicalSerialize({ stream, events: input.events.filter(event => event.targetId === stream.id) }),
  }])));
  return prepared;
};

/**
 * Executes one prepared occurrence through the shared cash-flow financial evaluator.
 * The filtered input is an internal mechanic, never a caller-supplied
 * executor, so recognition, obligations, funding, settlement, accounting,
 * effects, identities, and traces remain implemented exactly once.
 */
type CashCandidate = { readonly state: AuthoritativeState; readonly primitiveState: PrimitiveRuntimeStateStore };
export type CashOperationSummary = Pick<VerticalSlice2PeriodResult, "payrollWithholding" | "recurringIncomeRecognized" | "recurringExpenseRecognized" | "expenseCashSettlement" | "outstandingExpenseObligations" | "constraintOutcomes" | "liquidityShortfalls" | "diagnostics">;
export function executePreparedVerticalSlice2Occurrence(prepared: PreparedVerticalSlice2Period, occurrence: PreparedVerticalSlice2Occurrence, state: AuthoritativeState, primitiveState: PrimitiveRuntimeStateStore, input: VerticalSlice2Input, runContext: RunContext): CashCandidate & { readonly period: VerticalSlice2PeriodResult };
export function executePreparedVerticalSlice2Occurrence(prepared: PreparedVerticalSlice2Period, occurrence: PreparedVerticalSlice2Occurrence, state: AuthoritativeState, primitiveState: PrimitiveRuntimeStateStore, input: VerticalSlice2Input, runContext: RunContext, summary: SummaryOperationSink): CashCandidate & { readonly summary: CashOperationSummary };
export function executePreparedVerticalSlice2Occurrence(
  prepared: PreparedVerticalSlice2Period,
  occurrence: PreparedVerticalSlice2Occurrence,
  state: AuthoritativeState,
  primitiveState: PrimitiveRuntimeStateStore,
  input: VerticalSlice2Input,
  runContext: RunContext,
  summary?: SummaryOperationSink,
): CashCandidate & { readonly period?: VerticalSlice2PeriodResult; readonly summary?: CashOperationSummary } {
  const preparedContext = preparedContexts.get(prepared);
  if (preparedContext === undefined || !prepared.occurrences.includes(occurrence) ||
      (canonicalSerialize(preparedContext) !== canonicalSerialize(runContext) &&
      canonicalSerialize({ ...preparedContext, simulationStart: prepared.period.start, simulationEnd: prepared.period.end }) !== canonicalSerialize(runContext)))
    return invalidInput("Prepared VS2 occurrence or context changed", "runContext");
  const income = input.incomes.find((stream) => stream.id === occurrence.streamId);
  const sourceIncome = preparedIncomeSources.get(prepared)!.get(occurrence.streamId);
  if (sourceIncome !== undefined || income !== undefined) {
    if (sourceIncome?.reference !== income?.modeledPayroll ||
        sourceIncome?.signature !== canonicalSerialize({
          stream: income, events: input.events.filter(event => event.targetId === occurrence.streamId),
        }))
      return invalidInput("Prepared VS2 income or event source changed", "input");
  }
  const expense = input.expenses.find((stream) => stream.id === occurrence.streamId);
  if (income === undefined && expense === undefined) invalidInput(`Prepared VS2 occurrence ${occurrence.streamId} is not present in the fingerprinted input`, "input");
  const selected = income ?? expense!;
  const executableStream = income === undefined
    ? (() => {
        const { activationEventId: _activationEventId, terminationEventId: _terminationEventId, primitiveIds, ...rest } = selected as RecurringExpenseStream;
        const { activation: _activation, termination: _termination, ...eventFreePrimitiveIds } = primitiveIds;
        return { ...rest, primitiveIds: eventFreePrimitiveIds } as RecurringExpenseStream;
      })()
    : (() => {
        const { activationEventId: _activationEventId, terminationEventId: _terminationEventId, primitiveIds, ...rest } = selected as RecurringIncomeStream;
        const { activation: _activation, termination: _termination, ...eventFreePrimitiveIds } = primitiveIds;
        return { ...rest, primitiveIds: eventFreePrimitiveIds } as RecurringIncomeStream;
      })();
  const { sameInstantCashFlowOrder: _sameInstantCashFlowOrder, ...inputWithoutMixedOrder } = input;
  const filtered = income === undefined
    ? { ...inputWithoutMixedOrder, incomes: Object.freeze([]), expenses: Object.freeze([executableStream as RecurringExpenseStream]), events: Object.freeze([]) }
    : { ...inputWithoutMixedOrder, incomes: Object.freeze([executableStream as RecurringIncomeStream]), expenses: Object.freeze([]), events: Object.freeze([]) };
  const events = {
    closingState: state, primitiveState, effects: [], transactions: [], diagnostics: [], primitiveOutputs: [],
  };
  // Prepared occurrences remove event mechanics after event eligibility was evaluated.
  // The source binding must still be qualified against the exact original stream,
  // not its event-free execution projection.
  const request = { runContext: preparedContext, openingState: state, primitiveState, input: filtered,
    preparedEventTraceRefs: occurrence.eventTraceRefs,
    ...(income === undefined ? {} : { modeledSourceIncome: income, modeledSourceEvents: input.events }) };
  return summary === undefined ? executeCashFlowPeriodCandidate(request, prepared.period, events)
    : executeCashFlowPeriodCandidate(request, prepared.period, events, summary);
}

const outstandingExpenses = (state: AuthoritativeState, currency: Currency): Money => sumMoney(
  activeAuthoritativeClaims(state, "expense_payable").map((claim) => claim.outstandingAmount),
  currency,
);

interface VerticalSlice2InternalRunInput extends VerticalSlice2RunInput {
  /** Internal slice composition hook; callers supply an already validated monthly period. */
  readonly targetPeriods?: readonly Period[];
}

/** Shared financial evaluator; a prepared occurrence passes no event work or run wrapper. */
type CashFlowEvaluatorRequest = VerticalSlice2RunInput & {
  readonly modeledSourceIncome?: RecurringIncomeStream;
  readonly modeledSourceEvents?: VerticalSlice2Input["events"];
  readonly preparedEventTraceRefs?: readonly CalculationTraceRef[];
};
function executeCashFlowPeriodCandidate(request: CashFlowEvaluatorRequest, targetPeriod: Period, eventResult: PeriodWorkCandidate): CashCandidate & { readonly period: VerticalSlice2PeriodResult };
function executeCashFlowPeriodCandidate(request: CashFlowEvaluatorRequest, targetPeriod: Period, eventResult: PeriodWorkCandidate, summary: SummaryOperationSink): CashCandidate & { readonly summary: CashOperationSummary };
function executeCashFlowPeriodCandidate(
  request: CashFlowEvaluatorRequest,
  targetPeriod: Period,
  eventResult: PeriodWorkCandidate,
  summary?: SummaryOperationSink,
): CashCandidate & { readonly period?: VerticalSlice2PeriodResult; readonly summary?: CashOperationSummary } {
      let state = cloneAuthoritativeState(eventResult.closingState);
      const recognitions = evidenceBuffer<RecognitionFact>(summary);
      const proposals = evidenceBuffer<SettlementProposal>(summary);
      const settlements = evidenceBuffer<Settlement>(summary);
      const effects = evidenceBuffer<SemanticEffect>(summary, value => summary?.traces(value.traceRefs ?? []));
      const transactions = evidenceBuffer<AccountingTransaction>(summary, value => summary?.transaction(value));
      const outcomes: ConstraintOutcome[] = [];
      const shortfalls: LiquidityShortfall[] = [];
      const diagnostics: ValidationIssue[] = [...eventResult.diagnostics];
      const incomeOccurrences = evidenceBuffer<ProjectedCashFlowOccurrence>(summary);
      const expenseOccurrences = evidenceBuffer<ProjectedCashFlowOccurrence>(summary);
      const withholdingEvidence: PayrollWithholdingEvidence[] = [];
      const eventOutputs = new Map(eventResult.primitiveOutputs.map((output) => [output.workId, output.output]));
      // A trace for an evaluated no-op event is not causal lineage.
      const periodTraces: CalculationTraceRef[] = summary === undefined ? eventResult.primitiveOutputs
        .filter((output) => output.effects.length > 0)
        .flatMap((output) => [...(output.traceRefs ?? [])]) : evidenceBuffer<CalculationTraceRef>(summary, ref => summary.traces([ref]));
      let recognizedIncome = Money.zero(request.input.baseCurrency);
      let recognizedExpense = Money.zero(request.input.baseCurrency);
      let expenseSettlement = Money.zero(request.input.baseCurrency);

      const applyTransaction = (value: AccountingTransaction): void => {
        applyAccountingTransactionAtomically(state, value);
        transactions.push(value);
      };

      type CashFlowAction = { readonly scheduledAt: Instant; readonly kind: "income" | "expense"; readonly priority: number; readonly id: string; readonly execute: () => void };
      const actions: CashFlowAction[] = [];

      const addIncomeActions = (stream: RecurringIncomeStream): void => {
        // Schedule and temporal eligibility deliberately precede growth: an
        // inactive future schedule must never request a backwards month index.
        const scheduleTraces = mergeTraceRefs(traces(`income:${stream.id}:schedule`), stream.sourceTraceRefs)!;
        const scheduled = evaluatePrimitive({ primitiveId: "P03", input: { amount: stream.baseMonthlyAmount }, parameters: { schedule: stream.recurrence }, priorState: null, context: { ...primitiveContext(request, stream.id, stream.primitiveIds.recurrence, subtractMilliseconds(targetPeriod.end, 1), "income-recognition", scheduleTraces), period: targetPeriod } });
        for (const candidate of scheduled.output.occurrences) {
          const temporal = evaluatePrimitive({ primitiveId: "P04", input: { value: candidate.value }, parameters: { start: stream.start, end: stream.end ?? request.runContext.simulationEnd }, priorState: null, context: primitiveContext(request, stream.id, stream.primitiveIds.recurrence, candidate.scheduledAt, "income-eligibility", scheduleTraces) });
          const eventEligibility = eventRuntimeAllows(request.input, stream, eventOutputs, candidate.scheduledAt);
          if (!temporal.output.active || !eventEligibility.allowed) continue;
          const month = utcCalendarMonthDifference(stream.growthBaseAt, candidate.scheduledAt);
          const baseTraces = mergeTraceRefs(traces(`income:${stream.id}:base`, `income:${stream.id}:salary-growth-assumption`, `income:${stream.id}:growth:${month}`), stream.sourceTraceRefs)!;
          const growth = evaluatePrimitive({ primitiveId: "P08", input: { initial: stream.baseMonthlyAmount, rate: stream.growthRate }, parameters: { category: "recurring_occurrence_amount", timeBasis: growthTimeBasis(stream.growthRate, month) }, priorState: null, context: primitiveContext(request, stream.id, stream.primitiveIds.growth, candidate.scheduledAt, "income-growth", baseTraces) });
          const override = stream.modeledMonthlyPay?.[candidate.scheduledAt.slice(0, 4)];
          if (override !== undefined && (!stream.modeledPayroll || stream.householdWageSource))
            invalidInput("Only modeled salary can be overridden", `incomes.${stream.id}`);
          const effectivePay = override === undefined ? growth.output.value : new Money(decimal(override), request.input.baseCurrency);
          const recurrenceTraces = [...baseTraces, ...(override === undefined ? [] : traces(`income:${stream.id}:modeled-override:${candidate.scheduledAt.slice(0, 4)}`)), ...traces(`income:${stream.id}:recurrence`)];
          const recurrence = evaluatePrimitive({ primitiveId: "P03", input: { amount: effectivePay }, parameters: { schedule: stream.recurrence }, priorState: null, context: { ...primitiveContext(request, stream.id, stream.primitiveIds.recurrence, candidate.scheduledAt, "income-recognition", recurrenceTraces), period: targetPeriod } });
          const occurrence = recurrence.output.occurrences.find((value) => value.scheduledAt === candidate.scheduledAt)!;
          const amount = postedMoney(occurrence.value, request.input.baseCurrency);
          if (!amount.isPositive()) continue;
          const traceRefs = freezeTraceRefs([...recurrenceTraces, ...(request.preparedEventTraceRefs ?? eventEligibility.traceRefs)])!;
          const provenance = generatedProvenance(stream.primitiveIds.recurrence, occurrence.scheduledAt, occurrence.occurrenceId);
          actions.push({ scheduledAt: occurrence.scheduledAt, kind: "income", priority: payrollPriority(stream) ?? Number.MAX_SAFE_INTEGER, id: `${stream.id}:${occurrence.occurrenceId}`, execute: () => {
            const wageSource = stream.householdWageSource === undefined ? undefined : selectHouseholdWageOccurrence(stream.householdWageSource, occurrence.scheduledAt);
            const modeledPayroll = stream.modeledPayroll === undefined ? undefined : modeledPayrollOccurrence({
              householdId: request.input.householdId, stream: request.modeledSourceIncome ?? stream, context: request.runContext,
              at: occurrence.scheduledAt, period: targetPeriod, occurrenceId: occurrence.occurrenceId, gross: amount,
            }, state.accounts[stream.depositAccountId], request.modeledSourceEvents ?? request.input.events);
            if (wageSource === undefined && stream.modeledPayroll === undefined)
              invalidInput("INCOME_REQUIRES_QUALIFIED_ORIGINAL", `incomes.${stream.id}`);
            if (wageSource !== undefined && stream.ownerId === request.input.householdId)
              invalidInput("Household wages require a Person recipient", `incomes.${stream.id}.householdWageSource`);
            const householdWage = wageSource === undefined ? undefined : { source: wageSource, stream: wageStreamOriginal(request.modeledSourceIncome ?? stream), period: targetPeriod, context: {
              runId: request.runContext.runId, asOf: request.runContext.asOf, dataCutoff: request.runContext.dataCutoff,
              householdId: request.input.householdId, personId: domainId("person", stream.ownerId), bankAccountId: stream.depositAccountId,
              direction: "credit" as const, eventAt: occurrence.scheduledAt, eventId: `tx:recognition:income:${stream.id}:${occurrence.scheduledAt}`,
            } };
            const hasElections = Boolean(wageSource?.journalKind === "payroll_income" || wageSource?.health || wageSource?.fsa || stream.payrollContributions?.length || stream.payrollWithholding?.length);
            const transactionId = `tx:recognition:income:${stream.id}:${occurrence.scheduledAt}`;
            const directPosting = hasElections ? undefined : transaction(transactionId, occurrence.scheduledAt, "income", [
              { posting: "debit", type: "cash", amount, accountId: stream.depositAccountId, cashFlowClass: "operating" },
              { posting: "credit", type: "income", amount },
            ], traceRefs);
            const directEvidence = directPosting === undefined || householdWage === undefined ? undefined
              : qualifyHouseholdWage(householdWage.source, householdWage.context, {
                stream: householdWage.stream, incomeId: stream.id, occurrenceId: occurrence.occurrenceId,
                period: targetPeriod, gross: amount, transaction: directPosting,
              });
            // Elected payroll qualifies its full journal on an isolated candidate
            // before the period registers the income occurrence and recognition.
            const recognitionKey = `recognition:income:${stream.id}:${occurrence.scheduledAt}`;
            const payroll = hasElections
              ? payrollContributionCandidate(state, { id: transactionId, householdId: request.input.householdId, runContext: request.runContext, incomeId: stream.id, ownerId: stream.ownerId, occurrenceId: occurrence.occurrenceId, at: occurrence.scheduledAt, gross: amount, depositAccountId: stream.depositAccountId, allocations: stream.payrollContributions ?? [], ...(householdWage === undefined ? {} : { householdWage }), ...(modeledPayroll === undefined ? {} : { modeledPayroll }), ...(stream.payrollWithholding === undefined ? {} : { withholding: stream.payrollWithholding }), ...(stream.payrollTaxCreditAccountId === undefined ? {} : { taxCreditAccountId: stream.payrollTaxCreditAccountId }) })
              : undefined;
            if (payroll !== undefined) state = payroll.state;
            registerAuthoritativeIdentity(state.identities, "generatedOccurrenceKeys", occurrence.occurrenceId);
            const recognition = createRecognitionFact({ id: recognitionId(recognitionKey), category: "recurring_income", amount, recognizedAt: occurrence.scheduledAt, sourceOccurrenceKey: occurrence.occurrenceId, provenance, traceRefs }, state.identities.recognitionIds);
            registerAuthoritativeIdentity(state.identities, "recognitionIds", recognition.id);
            recognitions.push(recognition);
            effects.push(createSemanticEffect({ id: semanticEffectId(`effect:${recognition.id}`), kind: "recognition", category: "recurring_income", amount, occurredAt: occurrence.scheduledAt, sourceOccurrenceKey: occurrence.occurrenceId, recognitionId: recognition.id, provenance, traceRefs }));
            if (payroll !== undefined) {
              if (payroll.withholdingEvidence !== undefined) withholdingEvidence.push(payroll.withholdingEvidence);
              diagnostics.push(...payroll.diagnostics);
              for (const posted of payroll.transactions) transactions.push(posted);
            } else if (directPosting !== undefined) {
              if (directEvidence === undefined) applyTransaction(directPosting);
              else {
                applyHouseholdDomainTransactionAtomically(state, directPosting, directEvidence);
                transactions.push(directPosting);
              }
            }
            recognizedIncome = recognizedIncome.plus(amount);
            incomeOccurrences.push(Object.freeze({ streamId: stream.id, occurrenceId: occurrence.occurrenceId, scheduledAt: occurrence.scheduledAt, amount, provenance, traceRefs }));
            periodTraces.push(...traceRefs);
          }});
        }
      };

      const addExpenseActions = (stream: RecurringExpenseStream): void => {
        const scheduleTraces = mergeTraceRefs(traces(`expense:${stream.id}:schedule`), stream.sourceTraceRefs)!;
        const scheduled = evaluatePrimitive({ primitiveId: "P03", input: { amount: stream.baseMonthlyAmount }, parameters: { schedule: stream.recurrence }, priorState: null, context: { ...primitiveContext(request, stream.id, stream.primitiveIds.recurrence, subtractMilliseconds(targetPeriod.end, 1), "expense-recognition", scheduleTraces), period: targetPeriod } });
        for (const candidate of scheduled.output.occurrences) {
          const temporal = evaluatePrimitive({ primitiveId: "P04", input: { value: candidate.value }, parameters: { start: stream.start, end: stream.end ?? request.runContext.simulationEnd }, priorState: null, context: primitiveContext(request, stream.id, stream.primitiveIds.recurrence, candidate.scheduledAt, "expense-eligibility", scheduleTraces) });
          const eventEligibility = eventRuntimeAllows(request.input, stream, eventOutputs, candidate.scheduledAt);
          if (!temporal.output.active || !eventEligibility.allowed) continue;
          const month = utcCalendarMonthDifference(stream.inflationBaseAt, candidate.scheduledAt);
          const indexTraces = mergeTraceRefs(traces(`expense:${stream.id}:base`, `expense:${stream.id}:inflation-assumption`, `expense:${stream.id}:inflation-index:${month}`), stream.sourceTraceRefs)!;
          const baseIndex = decimal("100");
          const indexGrowth = evaluatePrimitive({ primitiveId: "P08", input: { initial: baseIndex, rate: stream.inflationRate }, parameters: { category: "series_quantity", timeBasis: growthTimeBasis(stream.inflationRate, month) }, priorState: null, context: primitiveContext(request, stream.id, stream.primitiveIds.indexGrowth, candidate.scheduledAt, "inflation-index", indexTraces) });
          const linkedTraces = [...indexTraces, ...traces(`expense:${stream.id}:inflation-linked`)];
          const linked = evaluatePrimitive({ primitiveId: "P13", input: { baseValue: stream.baseMonthlyAmount, baseIndex, currentIndex: indexGrowth.output.value as DecimalAmount }, parameters: { baseDate: civilDate(stream.inflationBaseAt.slice(0, 10)), indexIdentity: `synthetic-inflation:${stream.id}`, divisionRounding: new RoundingPolicy(18, "half_even") }, priorState: null, context: primitiveContext(request, stream.id, stream.primitiveIds.inflationLink, candidate.scheduledAt, "inflation-linked-expense", linkedTraces) });
          const recurrenceTraces = [...linkedTraces, ...traces(`expense:${stream.id}:recurrence`)];
          const recurrence = evaluatePrimitive({ primitiveId: "P03", input: { amount: linked.output.value }, parameters: { schedule: stream.recurrence }, priorState: null, context: { ...primitiveContext(request, stream.id, stream.primitiveIds.recurrence, candidate.scheduledAt, "expense-recognition", recurrenceTraces), period: targetPeriod } });
          const occurrence = recurrence.output.occurrences.find((value) => value.scheduledAt === candidate.scheduledAt)!;
          const amount = postedMoney(occurrence.value, request.input.baseCurrency);
          if (!amount.isPositive()) continue;
          const traceRefs = freezeTraceRefs([...recurrenceTraces, ...(request.preparedEventTraceRefs ?? eventEligibility.traceRefs)])!;
          const provenance = generatedProvenance(stream.primitiveIds.recurrence, occurrence.scheduledAt, occurrence.occurrenceId);
          actions.push({ scheduledAt: occurrence.scheduledAt, kind: "expense", priority: stream.settlementPriority ?? Number.MAX_SAFE_INTEGER, id: `${stream.id}:${occurrence.occurrenceId}`, execute: () => {
            const source = stream.householdExpenseSource;
            // Qualified expenses support a single, fully funded BANK debit.
            // Reject unsupported partial/multi-account policies before claims.
            if (source !== undefined && (stream.ownerId === request.input.householdId ||
                (state.accounts[stream.paymentAccountId]?.ownerId !== request.input.householdId &&
                  (source.original.family !== "health_premium" || state.accounts[stream.paymentAccountId]?.ownerId !== stream.ownerId)) ||
                !["checking", "savings"].includes(state.accounts[stream.paymentAccountId]?.kind ?? "") ||
                stream.fundingPolicy.allowPartial || stream.fundingPolicy.orderedSources.length !== 1 ||
                stream.fundingPolicy.orderedSources[0]!.accountId !== stream.paymentAccountId))
              invalidInput("Source-qualified expenses require a Person payer and one non-partial BANK source", `expenses.${stream.id}.householdExpenseSource`);
            const posted = postRecurringExpense(state, {
              expenseId: stream.id, payerId: stream.ownerId, bankAccountId: stream.paymentAccountId,
              payableId: stream.payableLiabilityId, occurrenceId: occurrence.occurrenceId, at: occurrence.scheduledAt,
              period: targetPeriod, amount, traceRefs, provenance, fundingPolicy: stream.fundingPolicy,
              ...(stream.recognitionProof === undefined ? {} : { recognitionProof: stream.recognitionProof }),
            }, source === undefined ? undefined : expected => qualifyHouseholdExpense(source, {
              runId: request.runContext.runId, asOf: request.runContext.asOf, dataCutoff: request.runContext.dataCutoff,
              householdId: request.input.householdId, personId: domainId("person", stream.ownerId),
              bankAccountId: stream.paymentAccountId, direction: "debit", eventAt: occurrence.scheduledAt,
              eventId: `settlement:${expected.claimId}`,
            }, expected));
            recognitions.push(posted.recognition);
            transactions.push(posted.recognitionTransaction);
            proposals.push(posted.proposal);
            effects.push(...posted.effects);
            outcomes.push(posted.funding.outcome); diagnostics.push(...posted.funding.issues);
            if (posted.funding.liquidityShortfall !== undefined) shortfalls.push(posted.funding.liquidityShortfall);
            if (posted.settlement !== undefined) {
              settlements.push(posted.settlement);
              transactions.push(posted.settlementTransaction!);
              expenseSettlement = expenseSettlement.plus(posted.settlement.amount);
            }
            recognizedExpense = recognizedExpense.plus(amount);
            expenseOccurrences.push(Object.freeze({ streamId: stream.id, occurrenceId: occurrence.occurrenceId, scheduledAt: occurrence.scheduledAt, amount, provenance, traceRefs }));
            periodTraces.push(...traceRefs);
          }});
        }
      };

      for (const stream of request.input.incomes) addIncomeActions(stream);
      for (const stream of request.input.expenses) addExpenseActions(stream);
      const actionsAt = new Map<Instant, CashFlowAction[]>();
      for (const action of actions) actionsAt.set(action.scheduledAt, [...(actionsAt.get(action.scheduledAt) ?? []), action]);
      for (const sameInstant of actionsAt.values()) {
        const payrolls = sameInstant.filter(action => action.kind === "income" && action.priority !== Number.MAX_SAFE_INTEGER);
        if (payrolls.length > 1 && new Set(payrolls.map(action => action.priority)).size !== payrolls.length) invalidInput("Same-instant payroll streams require distinct authored allocation priorities", "incomes.payrollContributions");
        const expenses = sameInstant.filter((action) => action.kind === "expense");
        if (expenses.length > 1 && (expenses.some((action) => action.priority === Number.MAX_SAFE_INTEGER) || new Set(expenses.map((action) => action.priority)).size !== expenses.length)) {
          invalidInput("Same-instant expense actions require distinct settlement priorities", "expenses");
        }
        if (sameInstant.some((action) => action.kind === "income") && expenses.length > 0 && request.input.sameInstantCashFlowOrder === undefined) {
          invalidInput("Same-instant income and expense actions require an explicit cash-flow order", "input.sameInstantCashFlowOrder");
        }
      }
      const kindRank = (kind: CashFlowAction["kind"]): number => request.input.sameInstantCashFlowOrder === "expense_before_income"
        ? (kind === "expense" ? 0 : 1)
        : (kind === "income" ? 0 : 1);
      actions.sort((left, right) => left.scheduledAt.localeCompare(right.scheduledAt)
        || kindRank(left.kind) - kindRank(right.kind)
        || (left.kind === "expense" && right.kind === "expense" || left.kind === "income" && right.kind === "income" && left.priority !== Number.MAX_SAFE_INTEGER && right.priority !== Number.MAX_SAFE_INTEGER ? left.priority - right.priority : 0)
        || left.id.localeCompare(right.id));
      for (const action of actions) action.execute();

      if (summary !== undefined) return Object.freeze({ state, primitiveState: eventResult.primitiveState,
        summary: Object.freeze({ recurringIncomeRecognized: recognizedIncome, recurringExpenseRecognized: recognizedExpense,
          ...(withholdingEvidence.length ? { payrollWithholding: Object.freeze(withholdingEvidence) } : {}),
          expenseCashSettlement: expenseSettlement, outstandingExpenseObligations: outstandingExpenses(state, request.input.baseCurrency),
          constraintOutcomes: Object.freeze(outcomes), liquidityShortfalls: Object.freeze(shortfalls), diagnostics: Object.freeze(diagnostics) }) });
      const periodResult: VerticalSlice2PeriodResult = Object.freeze({
        ...(withholdingEvidence.length ? { payrollWithholding: Object.freeze(withholdingEvidence) } : {}),
        period: Object.freeze({ ...targetPeriod }),
        recurringIncomeRecognized: recognizedIncome,
        recurringExpenseRecognized: recognizedExpense,
        expenseCashSettlement: expenseSettlement,
        endingCash: state.accounts[request.input.cashAccountId]!.cash,
        outstandingExpenseObligations: outstandingExpenses(state, request.input.baseCurrency),
        incomeOccurrences: Object.freeze(incomeOccurrences),
        expenseOccurrences: Object.freeze(expenseOccurrences),
        recognitions: Object.freeze(recognitions),
        settlementProposals: Object.freeze(proposals),
        settlements: Object.freeze(settlements),
        effects: Object.freeze(effects),
        transactions: Object.freeze(transactions),
        constraintOutcomes: Object.freeze(outcomes),
        liquidityShortfalls: Object.freeze(shortfalls),
        diagnostics: Object.freeze(diagnostics),
        traceRefs: mergeTraceRefs(periodTraces)!,
      });
      return Object.freeze({ state, primitiveState: eventResult.primitiveState, period: periodResult });
}

const runVerticalSlice2Internal = (request: VerticalSlice2InternalRunInput): VerticalSlice2RunResult => {
  const months = request.months ?? 360;
  const periods = request.targetPeriods ?? utcMonthlyPeriods(request.runContext.simulationStart, months);
  validateInput(request, periods, request.targetPeriods !== undefined);
  const requestedHorizon = Object.freeze({ start: periods[0]!.start, end: periods[periods.length - 1]!.end });
  const runMetadata = createRunMetadata(request.runContext, createInputFingerprint({
    runContext: request.runContext, openingState: request.openingState, model: modeledIncomeFingerprintInput(request.input), assumptions: { months },
  }));
  // Standalone long horizons use the same indexed immutable candidate state
  // as household execution. Otherwise each posting recopies the growing claim
  // and identity history, even though the financial evaluator is unchanged.
  let committedState = createIndexedExecutionState(cloneAuthoritativeState(request.openingState));
  let committedPrimitiveState = createPrimitiveRuntimeStateStore(request.primitiveState);
  const committedPeriods: VerticalSlice2PeriodResult[] = [];
  const runDiagnostics: ValidationIssue[] = [];
  for (const targetPeriod of periods) {
    try {
      assertIncomeSources(request.input, committedState, request.runContext);
      const events = executePeriodWorkCandidate({ period: targetPeriod, runContext: request.runContext,
        openingState: committedState, primitiveState: committedPrimitiveState, work: eventWork(request, targetPeriod) });
      const candidate = executeCashFlowPeriodCandidate(request, targetPeriod, events);
      committedState = candidate.state;
      committedPrimitiveState = candidate.primitiveState;
      committedPeriods.push(candidate.period);
      runDiagnostics.push(...candidate.period.diagnostics);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      const diagnostics = [...runDiagnostics, ...error.issues];
      return Object.freeze({
        status: "incomplete",
        runMetadata,
        requestedHorizon,
        stoppedAt: targetPeriod.start,
        ...(committedPeriods.length === 0 ? {} : { reachedThrough: committedPeriods[committedPeriods.length - 1]!.period.end }),
        state: committedState,
        primitiveState: committedPrimitiveState,
        periods: Object.freeze(committedPeriods),
        diagnostics: Object.freeze(diagnostics),
        displayInputs: Object.freeze({ asOf: request.runContext.asOf, dataCutoff: request.runContext.dataCutoff, generatedForecastFactKind: "model_generated" as const }),
      });
    }
  }

  return Object.freeze({
    status: "completed",
    runMetadata,
    requestedHorizon,
    reachedThrough: requestedHorizon.end,
    state: committedState,
    primitiveState: committedPrimitiveState,
    periods: Object.freeze(committedPeriods),
    diagnostics: Object.freeze(runDiagnostics),
    displayInputs: Object.freeze({ asOf: request.runContext.asOf, dataCutoff: request.runContext.dataCutoff, generatedForecastFactKind: "model_generated" as const }),
  });
};

/** Executes one VS2 month on private candidate state for slice composition. */
export const executeVerticalSlice2PeriodCandidate = (
  request: VerticalSlice2RunInput,
  period: Period,
  openingState: AuthoritativeState,
  primitiveState: PrimitiveRuntimeStateStore,
): { readonly state: AuthoritativeState; readonly primitiveState: PrimitiveRuntimeStateStore; readonly period: VerticalSlice2PeriodResult } => {
  const result = runVerticalSlice2Internal({ runContext: request.runContext, input: request.input, openingState, primitiveState, months: 1, targetPeriods: Object.freeze([period]) });
  if (result.status !== "completed" || result.periods[0] === undefined) {
    throw new ValidationError(result.diagnostics);
  }
  return Object.freeze({ state: result.state, primitiveState: result.primitiveState, period: result.periods[0] });
};

/** Runs VS2 through the same prepared occurrence seam used by household scheduling. */
const runVerticalSlice2Prepared = (request: VerticalSlice2RunInput): VerticalSlice2RunResult => {
  const months = request.months ?? 360;
  const periods = utcMonthlyPeriods(request.runContext.simulationStart, months);
  validateInput(request, periods);
  const requestedHorizon = Object.freeze({ start: periods[0]!.start, end: periods[periods.length - 1]!.end });
  const runMetadata = createRunMetadata(request.runContext, createInputFingerprint({ runContext: request.runContext, openingState: request.openingState, model: modeledIncomeFingerprintInput(request.input), assumptions: { months } }));
  // Keep S1 source/identity archive ancestry indexed across short prepared
  // horizons too; reindexing every month would reread every older original
  // and turn an O(events) source admission into O(events²).
  let committedState = createIndexedExecutionState(cloneAuthoritativeState(request.openingState));
  let committedPrimitiveState = createPrimitiveRuntimeStateStore(request.primitiveState);
  const committedPeriods: VerticalSlice2PeriodResult[] = [];
  const runDiagnostics: ValidationIssue[] = [];
  for (const period of periods) {
    try {
      const prepared = prepareVerticalSlice2Period(request.runContext, request.input, period, committedState, committedPrimitiveState);
      const remaining = new Map(prepared.occurrences.map((occurrence) => [occurrence.descriptor.id, occurrence]));
      const executed = new Set<string>();
      const parts: VerticalSlice2PeriodResult[] = [];
      let state = prepared.state;
      let primitiveState = prepared.primitiveState;
      while (remaining.size > 0) {
        const nextInstant = [...remaining.values()].map((occurrence) => occurrence.scheduledAt).sort()[0]!;
        const ready = [...remaining.values()]
          .filter((occurrence) => occurrence.scheduledAt === nextInstant)
          .filter((occurrence) => occurrence.descriptor.dependsOn.every((dependency) => executed.has(dependency)))
          .sort((left, right) => left.descriptor.id.localeCompare(right.descriptor.id));
        if (ready.length === 0) throw new ValidationError([{ severity: "error", code: "HOUSEHOLD_WORK_CYCLE", message: "VS2 occurrence dependencies contain a cycle.", entityType: "vertical_slice_2" }]);
        for (const occurrence of ready) {
          const executedOccurrence = executePreparedVerticalSlice2Occurrence(prepared, occurrence, state, primitiveState, request.input, request.runContext);
          state = executedOccurrence.state;
          primitiveState = executedOccurrence.primitiveState;
          parts.push(executedOccurrence.period);
          remaining.delete(occurrence.descriptor.id);
          executed.add(occurrence.descriptor.id);
        }
      }
      const currency = request.input.baseCurrency;
      const aggregate: VerticalSlice2PeriodResult = Object.freeze({
        ...(parts.some(part => part.payrollWithholding?.length) ? { payrollWithholding: Object.freeze(parts.flatMap(part => part.payrollWithholding ?? [])) } : {}),
        period: Object.freeze({ ...period }),
        recurringIncomeRecognized: parts.reduce((total, part) => total.plus(part.recurringIncomeRecognized), Money.zero(currency)),
        recurringExpenseRecognized: parts.reduce((total, part) => total.plus(part.recurringExpenseRecognized), Money.zero(currency)),
        expenseCashSettlement: parts.reduce((total, part) => total.plus(part.expenseCashSettlement), Money.zero(currency)),
        endingCash: state.accounts[request.input.cashAccountId]!.cash,
        outstandingExpenseObligations: outstandingExpenses(state, currency),
        incomeOccurrences: Object.freeze(parts.flatMap((part) => part.incomeOccurrences)),
        expenseOccurrences: Object.freeze(parts.flatMap((part) => part.expenseOccurrences)),
        recognitions: Object.freeze(parts.flatMap((part) => part.recognitions)),
        settlementProposals: Object.freeze(parts.flatMap((part) => part.settlementProposals)),
        settlements: Object.freeze(parts.flatMap((part) => part.settlements)),
        effects: Object.freeze(parts.flatMap((part) => part.effects)),
        transactions: Object.freeze(parts.flatMap((part) => part.transactions)),
        constraintOutcomes: Object.freeze(parts.flatMap((part) => part.constraintOutcomes)),
        liquidityShortfalls: Object.freeze(parts.flatMap((part) => part.liquidityShortfalls)),
        diagnostics: Object.freeze([...prepared.diagnostics, ...parts.flatMap((part) => part.diagnostics)]),
        traceRefs: mergeTraceRefs(prepared.traceRefs, ...parts.map((part) => part.traceRefs))!,
      });
      committedState = state;
      committedPrimitiveState = primitiveState;
      committedPeriods.push(aggregate);
      runDiagnostics.push(...aggregate.diagnostics);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return Object.freeze({ status: "incomplete", runMetadata, requestedHorizon, stoppedAt: period.start, ...(committedPeriods.length === 0 ? {} : { reachedThrough: committedPeriods[committedPeriods.length - 1]!.period.end }), state: committedState, primitiveState: committedPrimitiveState, periods: Object.freeze(committedPeriods), diagnostics: Object.freeze([...runDiagnostics, ...error.issues]), displayInputs: Object.freeze({ asOf: request.runContext.asOf, dataCutoff: request.runContext.dataCutoff, generatedForecastFactKind: "model_generated" as const }) });
    }
  }
  return Object.freeze({ status: "completed", runMetadata, requestedHorizon, reachedThrough: requestedHorizon.end, state: committedState, primitiveState: committedPrimitiveState, periods: Object.freeze(committedPeriods), diagnostics: Object.freeze(runDiagnostics), displayInputs: Object.freeze({ asOf: request.runContext.asOf, dataCutoff: request.runContext.dataCutoff, generatedForecastFactKind: "model_generated" as const }) });
};

/** Runs a deterministic monthly household cash-flow projection (360 months by default). */
export const runVerticalSlice2 = (request: VerticalSlice2RunInput): VerticalSlice2RunResult => {
  assertRunContext(request.runContext);
  admitS4OpeningSources(request.openingState, request.runContext);
  return (request.months ?? 360) > 24 ? runVerticalSlice2Internal({
    runContext: request.runContext, openingState: request.openingState, input: request.input,
    ...(request.months === undefined ? {} : { months: request.months }),
    ...(request.primitiveState === undefined ? {} : { primitiveState: request.primitiveState }),
  }) : runVerticalSlice2Prepared(request);
};

export const createVerticalSlice2PrimitiveId = (value: string): PrimitiveInstanceId => domainId("primitive-instance", value);
