import type { ExecutableHouseholdProjection } from "../householdExecution.js";
import { canonicalSerialize, type RunContext } from "../run.js";
import { assertMedicareRouteHistoryPreserved, assertMedicareRouteHistoryRuntimeInactive, cloneAuthoritativeState, indexHouseholdMedicareFrontier,
  snapshotAuthoritativeCheckpoint } from "../../state/index.js";
import { createPrimitiveRuntimeStateStore } from "../period.js";
import { utcMonthlyPeriods, type Instant, type Period } from "../../time/index.js";
import { Currency, DecimalAmount, Money, Quantity, Rate, Ratio, RoundingPolicy, Unit, USD } from "../../values/index.js";
import { modeledIncomeFingerprintInput } from "../d2/integration/householdWages/modeledPayroll.js";

const configurationSnapshots = new WeakSet<object>();
const capturedSourceRecords = new WeakSet<object>();
const sourceScalarPrototypes = new Set<object>([Money.prototype, Currency.prototype, Rate.prototype, Ratio.prototype, RoundingPolicy.prototype,
  DecimalAmount.prototype, Quantity.prototype, Unit.prototype]);
export const isImmutableSourceCapture = (value: object): boolean => capturedSourceRecords.has(value);

/** Copy caller configuration; structurally share only snapshots produced by this boundary. */
export const immutableConfiguration = <T>(value: T): T => {
  if (value !== null && typeof value === "object") {
    if (configurationSnapshots.has(value)) return value;
    if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
      const snapshot = Array.isArray(value) ? Object.freeze(value.map(immutableConfiguration))
        : Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, immutableConfiguration(item)])));
      configurationSnapshots.add(snapshot);
      return snapshot as T;
    }
  }
  return value;
};

/** Compare an observed reply with validated data without reading properties
 * through getters. The owning inventory decides when array order is a set. */
export function matchesCapturedSourceData(captured: unknown, fresh: unknown, unordered = false): boolean {
  if (captured === null || typeof captured !== "object")
    return Object.is(captured, fresh) && typeof captured !== "function" && typeof captured !== "symbol" &&
      (typeof captured !== "number" || Number.isFinite(captured));
  if (fresh === null || typeof fresh !== "object") return false;
  if (captured === fresh && capturedSourceRecords.has(captured)) return true;
  const prototype = Object.getPrototypeOf(captured);
  const observedPrototype = Object.getPrototypeOf(fresh);
  const plain = (p: unknown) => p === Object.prototype || p === null;
  if (observedPrototype !== prototype && !(plain(prototype) && plain(observedPrototype))) return false;
  if (prototype === DecimalAmount.prototype) {
    return Object.isFrozen(fresh) && !Reflect.ownKeys(fresh).length && (captured === fresh || !Reflect.ownKeys(captured).length) &&
      (captured as DecimalAmount).equals(fresh as DecimalAmount);
  }
  const array = prototype === Array.prototype;
  if (array && (!Array.isArray(captured) || !Array.isArray(fresh))) return false;
  const record = plain(prototype) || array;
  if (!record && (!sourceScalarPrototypes.has(prototype) ||
      !Object.isFrozen(fresh) || !Object.isFrozen(captured))) return false;
  const keys = Reflect.ownKeys(captured);
  if (captured !== fresh && keys.length !== Reflect.ownKeys(fresh).length || array && keys.length !== (captured as readonly unknown[]).length + 1) return false;
  const remaining: unknown[] | undefined = unordered && array ? [] : undefined;
  for (const key of keys) {
    const prior = Object.getOwnPropertyDescriptor(captured, key);
    const next = captured === fresh ? prior : Object.getOwnPropertyDescriptor(fresh, key);
    if (typeof key !== "string" || !prior || !next || !("value" in prior) || !("value" in next) ||
        prior.enumerable !== !(array && key === "length") || prior.enumerable !== next.enumerable) return false;
    if (array && key !== "length") {
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index < 0 || index >= keys.length - 1 || String(index) !== key) return false;
    }
    if (remaining && key !== "length") remaining.push(next.value);
    else if (!matchesCapturedSourceData(prior.value, next.value, unordered)) return false;
  }
  if (remaining?.length) {
    for (const item of captured as readonly unknown[]) {
      const match = remaining.findIndex(value => matchesCapturedSourceData(item, value, true));
      if (match === -1) return false;
      remaining.splice(match, 1);
    }
  }
  // An object can imitate Money's public fields without its private brand.
  // Compare after checking the descriptors without constructing another value.
  if (prototype === Money.prototype) Money.prototype.compare.call(fresh as Money, fresh as Money);
  if (prototype === Quantity.prototype) Quantity.prototype.compare.call(fresh as Quantity, fresh as Quantity);
  return true;
}

/** Capture only dense own-data records. A repeated field in one reply shares
 * its checked snapshot. Later publisher reads must still compare actual data. */
export function captureSourceData<T>(input: T): T {
  const snapshots = new WeakMap<object, object>();
  const active = new Set<object>();
  const invalid = (): never => { throw new Error("Invalid original publisher data"); };
  // Only the canonical currency and privately branded scalars can establish
  // immutable ancestry. Keep checking other supported scalar wrappers from
  // their own descriptors, even when the publisher returns the same object.
  const rememberScalar = (value: object): boolean => {
    if (isImmutableSourceCapture(value)) return true;
    const prototype = Object.getPrototypeOf(value);
    if (value !== USD && prototype !== DecimalAmount.prototype && prototype !== Money.prototype) return false;
    for (const key of Reflect.ownKeys(value)) {
      const child: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
      if (child !== null && typeof child === "object" && !rememberScalar(child)) return false;
    }
    capturedSourceRecords.add(value);
    return true;
  };
  const capture = (value: unknown): unknown => {
    if (value === null || typeof value !== "object")
      return matchesCapturedSourceData(value, value) ? value : invalid();
    if (capturedSourceRecords.has(value)) return value;
    const prior = snapshots.get(value);
    if (prior !== undefined) return prior;
    const prototype = Object.getPrototypeOf(value);
    const array = prototype === Array.prototype;
    // Signed payroll journals contain owned contribution and credit quantities.
    // Capture their exact amount and unit rather than treating an arbitrary
    // frozen class wrapper as recursively immutable source data.
    if (prototype === Unit.prototype) {
      const code = Object.getOwnPropertyDescriptor(value, "code");
      if (!Object.isFrozen(value) || Reflect.ownKeys(value).length !== 1 || !code?.enumerable ||
          !("value" in code) || typeof code.value !== "string") return invalid();
      const result = Unit.of(code.value);
      snapshots.set(value, result);
      capturedSourceRecords.add(result);
      return result;
    }
    if (prototype === Quantity.prototype) {
      const amount = Object.getOwnPropertyDescriptor(value, "amount"), unit = Object.getOwnPropertyDescriptor(value, "unit");
      if (!Object.isFrozen(value) || Reflect.ownKeys(value).length !== 2 || !amount?.enumerable || !unit?.enumerable ||
          !("value" in amount) || !("value" in unit) || !(amount.value instanceof DecimalAmount) || !(unit.value instanceof Unit)) return invalid();
      Quantity.prototype.compare.call(value as Quantity, value as Quantity);
      const result = new Quantity(capture(amount.value) as DecimalAmount, capture(unit.value) as Unit);
      snapshots.set(value, result);
      capturedSourceRecords.add(result);
      return result;
    }
    if (prototype === Rate.prototype) {
      // Rate freezes its wrapper but accepts the convention by reference.
      // Snapshot the convention before retaining a publisher's fixed terms.
      const amount = Object.getOwnPropertyDescriptor(value, "value");
      const convention = Object.getOwnPropertyDescriptor(value, "convention");
      if (active.has(value) || !Object.isFrozen(value) || Reflect.ownKeys(value).length !== 2 ||
          !amount?.enumerable || !(amount.value instanceof DecimalAmount) || !convention?.enumerable ||
          !("value" in convention) || convention.value === null || typeof convention.value !== "object" ||
          Object.getPrototypeOf(convention.value) !== Object.prototype) return invalid();
      active.add(value);
      const result = new Rate(capture(amount.value) as DecimalAmount, capture(convention.value) as Rate["convention"]);
      active.delete(value);
      snapshots.set(value, result);
      capturedSourceRecords.add(result);
      return result;
    }
    if (!array && prototype !== Object.prototype && prototype !== null) {
      if (!matchesCapturedSourceData(value, value)) return invalid();
      rememberScalar(value);
      return value;
    }
    if (active.has(value)) return invalid();
    active.add(value);
    const keys = Reflect.ownKeys(value);
    // Only ordinary frozen records made by this module can be retained. In
    // particular, a publisher's shallow freeze proves nothing about children.
    let retain = configurationSnapshots.has(value);
    let immutable = true;
    const field = (key: PropertyKey) => {
      const entry = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !entry?.enumerable || !("value" in entry)) return invalid();
      const child = capture(entry.value);
      retain &&= Object.is(child, entry.value);
      immutable &&= child === null || typeof child !== "object" || isImmutableSourceCapture(child);
      return child;
    };
    let result: object;
    if (array) {
      const length = Object.getOwnPropertyDescriptor(value, "length")?.value as number;
      if (!Array.isArray(value) || length !== keys.length - 1) return invalid();
      const items = [];
      for (let index = 0; index < length; index++) items.push(field(String(index)));
      result = items;
    } else result = Object.fromEntries(keys.map(key => [key, field(key)]));
    active.delete(value);
    result = retain && immutable ? value : Object.freeze(result);
    snapshots.set(value, result);
    configurationSnapshots.add(result);
    if (immutable) capturedSourceRecords.add(result);
    return result;
  };
  return capture(input) as T;
}

interface CashSchedule {
  readonly id: string;
  readonly recurrence: unknown;
  readonly primitiveIds: unknown;
}

const byId = <T extends { readonly id: string }>(items: readonly T[] | undefined): readonly T[] =>
  Object.freeze([...(items ?? [])].sort((a, b) => a.id.localeCompare(b.id)));

const cashDomain = (
  input: NonNullable<ExecutableHouseholdProjection["cashFlowInput"]>,
  previous?: { readonly schedules: readonly CashSchedule[];
    readonly occurrenceInput: (id: string) => NonNullable<ExecutableHouseholdProjection["cashFlowInput"]> | undefined },
) => {
  const snapshot = immutableConfiguration(input);
  const priorSchedules = new Map(previous?.schedules.map(schedule => [schedule.id, schedule]) ?? []);
  const occurrenceInputs = new Map<string, typeof snapshot>();
  for (const stream of snapshot.incomes) {
    const prior = previous?.occurrenceInput(stream.id);
    occurrenceInputs.set(stream.id, prior !== undefined && prior.incomes[0] === stream ? Object.freeze({
      ...snapshot, incomes: prior.incomes, expenses: prior.expenses,
    }) : Object.freeze({ ...snapshot, incomes: Object.freeze([stream]), expenses: Object.freeze([]) }));
  }
  for (const stream of snapshot.expenses) {
    const prior = previous?.occurrenceInput(stream.id);
    occurrenceInputs.set(stream.id, prior !== undefined && prior.expenses[0] === stream ? Object.freeze({
      ...snapshot, incomes: prior.incomes, expenses: prior.expenses,
    }) : Object.freeze({ ...snapshot, incomes: Object.freeze([]), expenses: Object.freeze([stream]) }));
  }
  return Object.freeze({ input: snapshot,
    occurrenceInput: (id: string) => occurrenceInputs.get(id),
    schedules: Object.freeze([...snapshot.incomes, ...snapshot.expenses].map(stream => {
      const prior = priorSchedules.get(stream.id);
      return prior !== undefined &&
        (prior.recurrence === stream.recurrence && prior.primitiveIds === stream.primitiveIds ||
          canonicalSerialize([prior.recurrence, prior.primitiveIds]) === canonicalSerialize([stream.recurrence, stream.primitiveIds]))
        ? prior : Object.freeze({ id: stream.id, recurrence: stream.recurrence, primitiveIds: stream.primitiveIds });
    })),
    canonical: Object.freeze({
    ...snapshot, incomes: byId(snapshot.incomes), expenses: byId(snapshot.expenses), events: byId(snapshot.events),
  }) });
};
const investmentDomain = (input: NonNullable<ExecutableHouseholdProjection["investmentInput"]>) => {
  const snapshot = immutableConfiguration(input);
  return Object.freeze({ input: snapshot, ruleBindings: snapshot.ruleCatalog,
    instructions: Object.freeze([...snapshot.transfers, ...snapshot.purchases, ...(snapshot.fees ?? [])]),
    canonical: Object.freeze({
    ...snapshot, transfers: byId(snapshot.transfers), purchases: byId(snapshot.purchases), fees: byId(snapshot.fees),
    returns: Object.freeze([...snapshot.returns].sort((a, b) => a.targetPositionId.localeCompare(b.targetPositionId))),
  }) });
};
const liabilityDomain = (input: NonNullable<ExecutableHouseholdProjection["liabilityInput"]>) => {
  const snapshot = immutableConfiguration(input);
  const loans = new Map(snapshot.loans.map(loan => [String(loan.id), loan]));
  return Object.freeze({ input: snapshot, canonical: Object.freeze({
    ...snapshot, loans: Object.freeze(byId(snapshot.loans).map(loan => Object.freeze({
      ...loan, extraPrincipalPayments: byId(loan.extraPrincipalPayments),
    }))),
  }), loan: (id: string) => loans.get(id),
    principalIds: Object.freeze([...new Set(snapshot.loans.map(loan => loan.principalLiabilityId))]),
    interestIds: Object.freeze([...new Set(snapshot.loans.map(loan => loan.interestPayableLiabilityId))]),
  });
};

export interface CompiledHouseholdKernel {
  readonly schemaVersion: "household-kernel-v1";
  readonly horizon: { readonly start: Instant; readonly months: number; readonly periods: readonly Period[] };
  readonly cash: ReturnType<typeof cashDomain> | undefined;
  readonly investments: ReturnType<typeof investmentDomain> | undefined;
  readonly liabilities: ReturnType<typeof liabilityDomain> | undefined;
  readonly executable: ExecutableHouseholdProjection;
  readonly canonicalInputs: unknown;
}

/** Domain-local replacement. Absent fields retain the corresponding invariant structure. */
export type HouseholdExecutionOverlay = Partial<ExecutableHouseholdProjection>;

const assemble = (
  executable: ExecutableHouseholdProjection,
  horizon: CompiledHouseholdKernel["horizon"],
  cash: CompiledHouseholdKernel["cash"],
  investments: CompiledHouseholdKernel["investments"],
  liabilities: CompiledHouseholdKernel["liabilities"],
): CompiledHouseholdKernel => {
  const { executionKernel: _executionKernel, ...economic } = executable;
  const snapshot = Object.freeze({
    ...economic,
    cashFlowInput: cash?.input, investmentInput: investments?.input, liabilityInput: liabilities?.input,
    scenarioBindings: immutableConfiguration(executable.scenarioBindings),
    standaloneAssets: immutableConfiguration(executable.standaloneAssets ?? []),
    ...(executable.nonInvestmentPositionIds === undefined ? {} : { nonInvestmentPositionIds: immutableConfiguration(executable.nonInvestmentPositionIds) }),
    contentionPolicy: immutableConfiguration(executable.contentionPolicy),
  });
  return Object.freeze({ schemaVersion: "household-kernel-v1", horizon, cash, investments, liabilities,
    executable: snapshot,
    canonicalInputs: Object.freeze({
      cashFlowInput: cash === undefined ? undefined : modeledIncomeFingerprintInput(cash.canonical),
      investmentInput: investments?.canonical, liabilityInput: liabilities?.canonical,
      scenarioBindings: snapshot.scenarioBindings, standaloneAssets: snapshot.standaloneAssets,
      ...(snapshot.nonInvestmentPositionIds === undefined ? {} : { nonInvestmentPositionIds: snapshot.nonInvestmentPositionIds }),
    }),
  });
};

/** Reusable engine seam. No browser, sampling, planning, or tax execution assumptions. */
export const compileHouseholdKernel = (
  executable: ExecutableHouseholdProjection, start: Instant, context?: RunContext,
): CompiledHouseholdKernel => {
  const opening = snapshotOpening(executable, start, context);
  return assemble({
    ...executable,
    reconciledOpeningState: opening,
    reconciledPrimitiveState: createPrimitiveRuntimeStateStore(executable.reconciledPrimitiveState),
  }, Object.freeze({ start, months: executable.executionMonths,
    periods: Object.freeze(utcMonthlyPeriods(start, executable.executionMonths).map(period => Object.freeze({ ...period }))),
  }), executable.cashFlowInput === undefined ? undefined : cashDomain(executable.cashFlowInput),
  executable.investmentInput === undefined ? undefined : investmentDomain(executable.investmentInput),
  executable.liabilityInput === undefined ? undefined : liabilityDomain(executable.liabilityInput));
};

function snapshotOpening(executable: ExecutableHouseholdProjection, start: Instant, context?: RunContext) {
  const state = executable.reconciledOpeningState;
  if (state.medicareRouteMonths !== undefined && context?.simulationStart === start) {
    const opening = snapshotAuthoritativeCheckpoint(state);
    indexHouseholdMedicareFrontier(context, opening, executable.participants ?? [], executable.cashFlowInput?.householdId);
    return opening;
  }
  assertMedicareRouteHistoryRuntimeInactive(state);
  return immutableConfiguration(cloneAuthoritativeState(state));
}

export const applyHouseholdExecutionOverlay = (
  kernel: CompiledHouseholdKernel, overlay: HouseholdExecutionOverlay, context?: RunContext,
): CompiledHouseholdKernel => {
  const next = { ...kernel.executable, ...overlay };
  if (kernel.executable.reconciledOpeningState.medicareRouteMonths !== undefined && context === undefined)
    assertMedicareRouteHistoryRuntimeInactive(kernel.executable.reconciledOpeningState);
  if (kernel.executable.reconciledOpeningState.medicareRouteMonths !== undefined &&
    next.reconciledOpeningState !== kernel.executable.reconciledOpeningState)
    assertMedicareRouteHistoryPreserved(kernel.executable.reconciledOpeningState, next.reconciledOpeningState);
  const archive = next.reconciledOpeningState.medicareRouteMonths !== undefined;
  const opening = archive || next.reconciledOpeningState !== kernel.executable.reconciledOpeningState
    ? snapshotOpening(next, kernel.horizon.start, context) : next.reconciledOpeningState;
  if (!archive) assertMedicareRouteHistoryRuntimeInactive(opening);
  if (next.cashFlowInput === kernel.cash?.input && next.investmentInput === kernel.investments?.input &&
      next.liabilityInput === kernel.liabilities?.input && next.executionMonths === kernel.horizon.months &&
      next.reconciledOpeningState === kernel.executable.reconciledOpeningState &&
      next.reconciledPrimitiveState === kernel.executable.reconciledPrimitiveState &&
      next.scenarioIdentity === kernel.executable.scenarioIdentity &&
      next.scenarioBindings === kernel.executable.scenarioBindings &&
      next.standaloneAssets === kernel.executable.standaloneAssets &&
      next.contentionPolicy === kernel.executable.contentionPolicy &&
      next.participants === kernel.executable.participants &&
      next.nonInvestmentPositionIds === kernel.executable.nonInvestmentPositionIds) return kernel;
  // A different execution length changes the horizon; unrelated domain structure still survives.
  const horizon = next.executionMonths === kernel.horizon.months ? kernel.horizon : Object.freeze({
    start: kernel.horizon.start, months: next.executionMonths,
    periods: Object.freeze(utcMonthlyPeriods(kernel.horizon.start, next.executionMonths).map(period => Object.freeze({ ...period }))),
  });
  return assemble({
    ...next,
    reconciledOpeningState: opening,
    reconciledPrimitiveState: next.reconciledPrimitiveState === kernel.executable.reconciledPrimitiveState
      ? next.reconciledPrimitiveState : createPrimitiveRuntimeStateStore(next.reconciledPrimitiveState),
  }, horizon,
  next.cashFlowInput === kernel.cash?.input ? kernel.cash : next.cashFlowInput === undefined ? undefined : cashDomain(next.cashFlowInput, kernel.cash),
  next.investmentInput === kernel.investments?.input ? kernel.investments : next.investmentInput === undefined ? undefined : investmentDomain(next.investmentInput),
  next.liabilityInput === kernel.liabilities?.input ? kernel.liabilities : next.liabilityInput === undefined ? undefined : liabilityDomain(next.liabilityInput));
};

/** Serialize each member once before comparison; preserve the pre-R3 sort exactly. */
export const canonicalDescriptorOrder = <T>(items: readonly T[]): readonly T[] =>
  items.map(item => ({ item, key: canonicalSerialize(item) }))
    .sort((a, b) => a.key.localeCompare(b.key)).map(entry => entry.item);
