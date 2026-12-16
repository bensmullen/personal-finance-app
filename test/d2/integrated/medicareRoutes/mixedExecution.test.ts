import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { PerformanceObserver, PerformanceRecord } from "../../../../src/diagnostics/index.js";
import { domainId } from "../../../../src/identity/index.js";
import { claimId } from "../../../../src/semantics/identity.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../src/funding/index.js";
import { applyAccountingTransactionAtomically, assertMedicareRouteHistoryFrontier, assertMedicareRouteHistoryRuntimeInactive,
  cloneAuthoritativeState, createAuthoritativeState, createIndexedExecutionState, isMixedMedicareAuthorityParticipant,
  medicareRouteDueCommitmentKey, medicareRouteInventoryKey, medicareRouteMonthCommitmentKey,
  observeAuthoritativeSourceHistory, requalifyD2SettlementReceiptHistory, stageMixedMedicareNonmonetaryDue } from "../../../../src/state/index.js";
import { createMixedMedicareRouteParticipant, medicareRouteRunScopeVersion, prepareMedicareRouteMonthDescriptor,
  qualifyMedicareRouteMonthDescriptor, readMedicareRouteRunScope } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { portableHouseholdParticipant, restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { compileHouseholdKernel } from "../../../../src/simulation/r3/compiledHousehold.js";
import { instant } from "../../../../src/time/index.js";
import { runCompiledHouseholdProjection, runHouseholdForecastSummary, type HouseholdKernelParticipant } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { equalHouseholdReplaySummaries } from "../../../../src/simulation/householdExecution.js";
import { summarizeHouseholdPeriod } from "../../../../src/simulation/r3/forecastSummary.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { attachSsaMedicare, createSsaMedicareParticipant } from "../../../../src/simulation/d2/integration/ssaMedicare/index.js";
import { attachMedicareBank } from "../../../../src/simulation/d2/integration/medicareBank/index.js";
import type { VerticalSlice2Input } from "../../../../src/simulation/verticalSlice2.js";
import type { FixedAmortizingLoan } from "../../../../src/simulation/verticalSlice4.js";
import { civilDate } from "../../../../src/time/index.js";
import { money, Quantity, Rate, rateConvention, ratePeriod, RoundingPolicy, SHARE, USD, type Money } from "../../../../src/values/index.js";
import { bank, household, payable, person, uuid } from "../medicareBank/scenario.js";
import { dayStart, publishedMixedRun } from "./mixedPortableWorker.js";
import { employerWage } from "../../../fixtures/employerWage.js";
import { observation } from "./scenario.js";

const fixture = publishedMixedRun([5], { variants: true, authorLegacySsaOpening: true });
const f = fixture.build(fixture.runs[0]!);
const request = { compiled: f.kernel.executable, runContext: f.context };
const amount = (actual: Money, expected: string) => expect(actual.equals(money(expected))).toBe(true);
const keys = (value: object | undefined) => Object.keys(value ?? {}).sort();
const ordered = (values: readonly string[]) => [...values].sort();
const openingSnapshot = canonicalSerialize(f.opening);

afterEach(() => {
  for (const key of Object.keys(fixture.book.controls) as (keyof typeof fixture.book.controls)[]) delete fixture.book.controls[key];
  fixture.book.publishScope(f.context.runId, [fixture.runs[0]!.publication]);
});

function unrelatedCash(date: string, account = bank(1), payer = person(2)): VerticalSlice2Input {
  const at = dayStart(date), end = dayStart("2026-07-01"), zero = Rate.fromDecimal("0", rateConvention.effectiveAnnual());
  const primitive = (n: number) => domainId("primitive-instance", uuid(9300 + n));
  const { income } = employerWage(f.context, { householdId: household, personId: person(), incomeId: uuid(9301), bankAccountId: account,
    employerId: "Independent employer", firstPayday: date, gross: "30", endDate: "2026-07-01" });
  return { householdId: household, ownerId: person(), cashAccountId: account, expensePayableLiabilityId: payable("part_a", 1),
    baseCurrency: USD, sameInstantCashFlowOrder: "income_before_expense", events: [],
    incomes: [income],
    expenses: [{ id: domainId("expense", uuid(9304)), ownerId: payer, paymentAccountId: account,
      baseMonthlyAmount: money("10"), start: at, end, inflationRate: zero, inflationBaseAt: at,
      payableLiabilityId: payable("part_a", 1), settlementPriority: 0,
      recurrence: { kind: "utc_monthly", anchor: at, invalidDayPolicy: "skip" },
      fundingPolicy: createFundingPolicy({ id: fundingPolicyId("test-ordinary"),
        orderedSources: [{ kind: "cash_account", accountId: account }], allowPartial: false, insufficientFundsBehavior: "unfunded" }),
      primitiveIds: { recurrence: primitive(5), inflationLink: primitive(6), indexGrowth: primitive(7) } }],
  };
}

describe("scheduled mixed Medicare execution", () => {
  const timings: { witness: string; ms: number }[] = [];
  const measure = <T>(witness: string, action: () => T): T => {
    const start = performance.now();
    try { return action(); }
    finally { timings.push({ witness, ms: Math.round(performance.now() - start) }); }
  };
  afterAll(() => console.info("Mixed Medicare execution phases", JSON.stringify(timings)));
  let baseline: ReturnType<typeof captureBaseline> | undefined;
  let independentBaseline: ReturnType<typeof captureBaseline> | undefined;
  function captureBaseline(result: ReturnType<typeof runCompiledHouseholdProjection>) {
    return Object.freeze({ state: canonicalSerialize(result.state), runMetadata: canonicalSerialize(result.runMetadata),
      periods: Object.freeze(result.periods.map(summarizeHouseholdPeriod)) });
  }
  const readBaseline = () => baseline ??= measure("all-route detail", () => captureBaseline(runCompiledHouseholdProjection(request)));
  const readIndependent = () => independentBaseline ??= measure("all-route reference", () => captureBaseline(reference(request)));

  it("commits actual gross, deductions, net and all-or-none BANK outcomes with exact due and journal identities", () => {
    const actual = measure("all-route detail", () => runCompiledHouseholdProjection(request));
    baseline = captureBaseline(actual);
    expect(actual.reachedThrough).toBe(f.context.simulationEnd);
    expect(actual.stoppedAt).toBeUndefined();
    expect(actual.status).toBe("incomplete"); // Unsupported tax outputs remain visible.

    const oracles = [
      ["1500", "210.17", "130.17", "0", "1574.77"],
      ["80", "200", "0", "120", "1574.77"],
      ["3000", "200", "80", "120", "4374.77"],
      ["1500", "120", "0", "240", "5874.77"],
      ["0", "0", "0", "240", "5874.77"],
    ] as const;
    for (const [i, [gross, expense, paid, owing, cash]] of oracles.entries()) {
      const period = actual.periods[i]!;
      amount(period.cashFlow!.recurringIncomeRecognized, gross);
      amount(period.cashFlow!.recurringExpenseRecognized, expense);
      amount(period.cashFlow!.expenseCashSettlement, paid);
      amount(period.cashFlow!.outstandingExpenseObligations, owing);
      amount(period.cash, cash);
    }
    const inventory = f.qualified.flatMap(month => month.expected.map(row => row.key));
    const allRows = actual.state.medicareRouteDueCoverage!;
    expect(keys(allRows)).toEqual(ordered(inventory));
    expect(keys(actual.state.medicareRouteMonths)).toEqual(ordered(f.qualified.map(month => month.descriptor.monthKey)));
    const deposits = f.qualified.flatMap(month => month.descriptor.ssa.map(event => event.eventId));
    const banks = f.qualified.flatMap(month => month.descriptor.bank);
    const paid = banks.filter(event => allRows[event.claimId]?.kind === "bank_paid");
    expect(paid).toHaveLength(3);
    const recognized = banks.map(event => `tx:recognition:${event.physicalClaimId.slice("obligation:".length)}`);
    const settlements = paid.map(event => `tx:${event.eventId}`);
    expect(ordered(actual.state.identities.postedTransactionIds)).toEqual(ordered([...deposits, ...recognized, ...settlements]));
    expect(keys(actual.state.d2PostedTransactions)).toEqual(ordered([...deposits, ...settlements]));
    expect(Object.values(actual.state.ssaMedicarePayments!).every(value => value.version === "ssa-medicare-payment/v4")).toBe(true);
    const commitments = actual.state.identities.externalIdempotencyKeys.filter(id => id.includes(":medicare-route-"));
    expect(ordered(commitments)).toEqual(ordered([
      ...Object.entries(actual.state.medicareRouteMonths!).map(([key, row]) => medicareRouteMonthCommitmentKey(key, row)),
      ...Object.entries(allRows).map(([key, row]) => medicareRouteDueCommitmentKey(key, row)),
    ]));
    const ssa = actual.periods[0]!.transactions.find(tx => tx.type === "ssa_medicare_same_event")!;
    expect(ssa.legs.map(leg => [leg.type, leg.posting, leg.amount.amount.toString()])).toStrictEqual([
      ["cash", "debit", "1420"], ["expense", "debit", "80"], ["income", "credit", "1500"],
    ]);
    expect(actual.periods[1]!.transactions.find(tx => tx.type === "ssa_medicare_same_event")!.legs.map(leg => leg.type)).toStrictEqual(["expense", "income"]);
    amount(actual.state.accounts[bank(0)]!.cash, "0");
    amount(actual.state.accounts[bank(1)]!.cash, "39.99");
    amount(actual.state.accounts[bank(5)]!.cash, "1517.39");
    expect(canonicalSerialize(f.opening)).toBe(openingSnapshot);
    expect(() => assertMedicareRouteHistoryRuntimeInactive(actual.state)).toThrow();
    expect(() => createIndexedExecutionState(actual.state)).toThrow();
    expect(() => applyAccountingTransactionAtomically(actual.state, ssa)).toThrow(/execution mode/);
  });

  it("matches the independent reference state and run identity for all mixed routes", () => {
    const actual = readBaseline(), independent = readIndependent();
    expect(independent.state).toBe(actual.state);
    expect(independent.runMetadata).toBe(actual.runMetadata);
  });

  it("matches both detailed evaluators in the optimized summary for all mixed routes", () => {
    const actual = readBaseline(), independent = readIndependent();
    const summary = measure("all-route summary", () => runHouseholdForecastSummary({ kernel: f.kernel, runContext: f.context }));
    expect(equalHouseholdReplaySummaries(actual.periods, summary.periods)).toBe(true);
    expect(equalHouseholdReplaySummaries(independent.periods, summary.periods)).toBe(true);
    expect(canonicalSerialize(summary.state)).toBe(actual.state);
  });

  it("requalifies returned states at exact original and later observation clocks", () => {
    const actual = runCompiledHouseholdProjection(request);
    const independent = reference(request);
    const summary = runHouseholdForecastSummary({ kernel: f.kernel, runContext: f.context });
    const later = createRunContext({ ...f.context, ...observation });
    const originalEvent = f.qualified[0]!.descriptor.ssa[0]!;
    expect(() => qualifyMedicareRouteMonthDescriptor(f.qualified[0]!.descriptor, f.context)).toThrow(/Unexpected native month fields/);
    const clocks = new Set<string>();
    fixture.book.controls.nativeObservation = (kind, context) => {
      if (kind === "medicare" && context.eventId === originalEvent.eventId) {
        expect(context.runId).toBe(f.context.runId);
        expect(context.eventAt).toBe(originalEvent.eventAt);
        clocks.add(canonicalSerialize({ asOf: context.asOf, dataCutoff: context.dataCutoff }));
      }
    };
    const states = [actual.state, summary.state, independent.state];
    const observers = [observeAuthoritativeSourceHistory, requalifyD2SettlementReceiptHistory];
    for (const state of states) for (const observe of observers) {
      clocks.clear();
      observe(state, f.context);
      expect(clocks).toEqual(new Set([canonicalSerialize({ asOf: f.context.asOf, dataCutoff: f.context.dataCutoff })]));
      clocks.clear();
      observe(state, later);
      expect(clocks).toEqual(new Set([canonicalSerialize({ asOf: f.context.asOf, dataCutoff: f.context.dataCutoff }),
        canonicalSerialize(observation)]));
    }
    fixture.book.controls.medicare = inventory => inventory.checkedAt === later.asOf ? undefined : inventory;
    for (const state of states) for (const observe of observers) {
      expect(() => observe(state, later)).toThrow(/original|Medicare/i);
      expect(() => observe(state, f.context)).not.toThrow();
    }
    delete fixture.book.controls.medicare;
    const changed = cloneAuthoritativeState(actual.state);
    const paid = f.qualified[0]!.descriptor.bank.find(event => actual.state.medicareRouteDueCoverage?.[event.claimId]?.kind === "bank_paid")!;
    const account = changed.accounts[paid.bankAccountId]!;
    changed.accounts[paid.bankAccountId] = { ...account, ownerId: person(2) };
    expect(() => observeAuthoritativeSourceHistory(changed, f.context)).toThrow(/BANK/i);
    expect(actual.state.accounts[paid.bankAccountId]!.ownerId).toBe(household);
    const archiveOnly = createAuthoritativeState({ ...summary.state });
    fixture.book.removeScope(f.context.runId);
    for (const observe of observers) {
      for (const state of states) expect(() => observe(state, f.context)).toThrow(/scope changed/);
      expect(() => observe(f.opening, f.context)).not.toThrow();
      expect(() => observe(archiveOnly, f.context)).not.toThrow();
    }
  }, 30_000);

  it("runs actual disjoint ordinary VS2 writers on archive-bearing candidates in both evaluators", () => {
    const started = performance.now();
    const mixedDate = f.qualified[0]!.descriptor.ssa[0]!.eventAt.slice(0, 10);
    const compiled = { ...request.compiled, cashFlowInput: unrelatedCash(mixedDate) };
    const readOwners = () => fixture.runs[0]!.months.reduce((reads, month) => ({
      route: reads.route + month.publishers.meter.route.reads,
      a1: reads.a1 + month.publishers.meter.a1.reads,
      legal: reads.legal + Object.entries(month.publishers.meter)
        .filter(([owner]) => owner !== "route" && owner !== "a1").reduce((sum, [, entry]) => sum + entry.reads, 0),
      ssa: reads.ssa + month.meter.ssa.reads,
      medicare: reads.medicare + month.meter.medicare.reads,
      expense: reads.expense + month.meter.expense.reads,
      bank: reads.bank + month.meter.bank.reads,
    }), { route: 0, a1: 0, legal: 0, ssa: 0, medicare: 0, expense: 0, bank: 0 });
    const ownerDelta = (before: ReturnType<typeof readOwners>, after: ReturnType<typeof readOwners>) =>
      Object.fromEntries((Object.keys(after) as (keyof typeof after)[]).map(owner => [owner, after[owner] - before[owner]]));
    const run = (evaluate: (input: typeof request, observer: PerformanceObserver) => ReturnType<typeof runCompiledHouseholdProjection>) => {
      const phases: { phase: PerformanceRecord["phase"]; ms: number | undefined }[] = [];
      const scope = fixture.book.scopeMeter;
      const fullBefore = scope.reads, compactBefore = scope.compactReads;
      const ownersBefore = readOwners();
      let beforeRelease: { at: number; owners: ReturnType<typeof readOwners> } | undefined;
      const observer: PerformanceObserver = {
        context: { runId: f.context.runId, dataClassification: "synthetic", executionLocation: "local_node",
          modelCounts: {}, cacheState: "not_applicable" },
        clock: { now: () => performance.now() },
        sink: { record: ({ phase, durationMs }) => {
          beforeRelease ??= { at: performance.now(), owners: readOwners() };
          phases.push({ phase, ms: durationMs });
        } },
      };
      const started = performance.now();
      const result = evaluate({ ...request, compiled }, observer);
      const finished = performance.now(), ownersAfter = readOwners();
      return { result, ms: finished - started, phases, ownerReads: ownerDelta(ownersBefore, ownersAfter),
        release: beforeRelease === undefined ? undefined : { ms: finished - beforeRelease.at,
          ownerReads: ownerDelta(beforeRelease.owners, ownersAfter) },
        fullReads: scope.reads - fullBefore, compactReads: scope.compactReads - compactBefore };
    };
    const { result: actual, ...optimized } = run(runCompiledHouseholdProjection);
    const { result: independent, ...comparison } = run(reference);
    const ownerCeilings = { route: 99, a1: 296, legal: 3200, ssa: 111, medicare: 111, expense: 180, bank: 301 };
    const releaseCeilings = { route: 15, a1: 40, legal: 544, ssa: 15, medicare: 15, expense: 31, bank: 51 };
    for (const sample of [optimized, comparison]) {
      expect(sample.fullReads).toBeLessThanOrEqual(2);
      expect(sample.compactReads).toBeLessThanOrEqual(8);
      expect(sample.release).toBeDefined();
      for (const owner of Object.keys(ownerCeilings) as (keyof typeof ownerCeilings)[]) {
        expect(sample.ownerReads[owner]).toBeLessThanOrEqual(ownerCeilings[owner]);
        expect(sample.release!.ownerReads[owner]).toBeLessThanOrEqual(releaseCeilings[owner]);
      }
    }
    expect(actual.stoppedAt).toBeUndefined();
    expect(canonicalSerialize(actual.state)).toBe(canonicalSerialize(independent.state));
    amount(actual.periods[0]!.cashFlow!.recurringIncomeRecognized, "1530");
    amount(actual.periods[0]!.cashFlow!.recurringExpenseRecognized, "220.17");
    amount(actual.periods[0]!.cashFlow!.expenseCashSettlement, "140.17");
    console.info("Mixed Medicare disjoint VS2 phases", JSON.stringify({ optimized, reference: comparison,
      combinedMs: performance.now() - started }));
  }, 10_000);

  function canonicalLoanAndValuation() {
    const primitive = (n: number) => domainId("primitive-instance", uuid(9900 + n));
    const principal = domainId("liability", uuid(9901)), interest = domainId("liability", uuid(9902));
    const position = domainId("position", uuid(9903)), account = bank(5);
    const rounding = RoundingPolicy.currency(2, "half_up");
    const calendarMonth = ratePeriod("1", "calendar_month");
    const loan: FixedAmortizingLoan = { id: domainId("loan-contract", uuid(9904)), ownerId: household,
      principalLiabilityId: principal, interestPayableLiabilityId: interest, originalPrincipal: money("100"),
      annualRate: Rate.fromDecimal("0", rateConvention.nominalAnnual(12)), totalPayments: 2,
      rateType: "fixed", paymentFrequency: "monthly", interestConvention: "nominal_annual_12", amortization: "fully_amortizing",
      paymentResetPolicy: "fixed_no_recast", interestCapitalization: "none", partialPaymentPolicy: "all_or_nothing",
      paymentSchedule: { kind: "utc_monthly", anchor: dayStart("2026-06-26"), invalidDayPolicy: "skip" },
      fundingPolicy: createFundingPolicy({ id: fundingPolicyId("test-fixed-loan"), orderedSources: [{ kind: "cash_account", accountId: bank(4) }],
        allowPartial: false, insufficientFundsBehavior: "unfunded" }), settlementPriority: 1, extraPrincipalPayments: [], postingRounding: rounding,
      primitiveIds: { schedule: primitive(5), amortization: primitive(6), accrual: primitive(7) } };
    const opening = createAuthoritativeState({ ...f.opening, liabilities: { ...f.opening.liabilities,
      [principal]: { id: principal, balance: money("100") }, [interest]: { id: interest, balance: money("0") } }, positions: {
      [position]: { id: position, accountId: account, price: money("100"), quantity: Quantity.parse("1", SHARE), carryingValue: money("100") },
    } });
    return { ...request.compiled, reconciledOpeningState: opening,
      investmentInput: { householdId: household, ownerId: person(1), baseCurrency: USD, valuationAccountingPolicy: "economic_only" as const,
        ruleCatalog: [], transfers: [], purchases: [], fees: [], returns: [{ targetPositionId: position, accountId: account,
          rate: Rate.fromDecimal("0.01", rateConvention.periodic(calendarMonth)), returnBasis: { kind: "periodic" as const, period: calendarMonth },
          timing: "end_of_period_on_opening_quantity" as const, priceRounding: rounding, primitiveIds: { compounding: primitive(8), markToMarket: primitive(9) } }] },
      liabilityInput: { householdId: household, ownerId: person(), baseCurrency: USD, loans: [loan] },
    };
  }

  let loanAndValuation: ReturnType<typeof captureBaseline> | undefined;
  it("runs canonical loan service and valuation after mixed archive appends", () => {
    const compiled = canonicalLoanAndValuation();
    const result = measure("loan and valuation detail", () => runCompiledHouseholdProjection({ ...request, compiled }));
    loanAndValuation = captureBaseline(result);
    expect(result.stoppedAt).toBeUndefined();
    amount(result.periods[0]!.investmentValue, "101");
    amount(result.periods[0]!.liability!.principalReduction, "50");
    amount(result.state.liabilities[compiled.liabilityInput.loans[0]!.principalLiabilityId]!.balance, "0");
  });

  it("matches the reference with canonical loan service and valuation after mixed archive appends", () => {
    const compiled = canonicalLoanAndValuation();
    const actual = loanAndValuation ??= measure("loan and valuation detail", () => captureBaseline(runCompiledHouseholdProjection({ ...request, compiled })));
    const independent = measure("loan and valuation reference", () => reference({ ...request, compiled }));
    expect(actual.state).toBe(canonicalSerialize(independent.state));
  });

  it("matches the summary with canonical loan service and valuation after mixed archive appends", () => {
    const compiled = canonicalLoanAndValuation();
    const actual = loanAndValuation ??= measure("loan and valuation detail", () => captureBaseline(runCompiledHouseholdProjection({ ...request, compiled })));
    const summary = measure("loan and valuation summary", () =>
      runHouseholdForecastSummary({ kernel: compileHouseholdKernel(compiled, f.context.simulationStart), runContext: f.context }));
    expect(equalHouseholdReplaySummaries(actual.periods, summary.periods)).toBe(true);
  });

  let disjointSsaSummary: ReturnType<typeof buildDisjointSsaSummary> | undefined;
  function buildDisjointSsaSummary() {
    const earlier = fixture.legacySsaOpening!;
    const descriptor = prepareMedicareRouteMonthDescriptor(earlier.input).descriptor;
    const context = createRunContext({ ...f.context, runId: earlier.input.runId, scenarioId: earlier.input.scenarioId,
      simulationStart: dayStart("2026-05-01"), simulationEnd: f.context.simulationStart });
    const event = descriptor.ssa[0]!;
    const { ssaPublisherId, medicarePublisherId, bankAccountId, personId, eventAt, eventId } = event;
    const kernel = attachSsaMedicare(compileHouseholdKernel({ ...request.compiled, scenarioIdentity: context.scenarioId,
      participants: [], executionMonths: 1 }, context.simulationStart), {
      householdId: household, personId, payments: [], nativePayments: [{ ssaPublisherId, medicarePublisherId, bankAccountId, personId, eventAt, eventId }],
    });
    const prior = runCompiledHouseholdProjection({ compiled: kernel.executable, runContext: context });
    expect(prior.periods).toHaveLength(1);
    expect(prior.state.medicareRouteMonths).toBeUndefined();
    const receipt = Object.values(prior.state.ssaMedicarePayments!)[0]!;
    expect(receipt.version).toBe("ssa-medicare-payment/v3");
    const compiled = { ...request.compiled, reconciledOpeningState: createAuthoritativeState(prior.state) };
    const summary = runHouseholdForecastSummary({ kernel: compileHouseholdKernel(compiled, f.context.simulationStart), runContext: f.context });
    expect(canonicalSerialize(summary.state.ssaMedicarePayments![receipt.id])).toBe(canonicalSerialize(receipt));
    return summary;
  }

  it("preserves disjoint native-v3 SSA opening receipts through mixed scheduling", () => {
    disjointSsaSummary = measure("disjoint native-v3 opening and mixed summary", buildDisjointSsaSummary);
  });

  it("admits the exact portable mixed summary with a disjoint native-v3 opening receipt", () => {
    const summary = disjointSsaSummary ??= measure("disjoint native-v3 opening and mixed summary", buildDisjointSsaSummary);
    measure("disjoint native-v3 portable admission", () =>
      expect(restorePortableHouseholdReplayArtifact(createPortableHouseholdReplayArtifact(summary)).periods).toHaveLength(5));
  });

  it("refuses a native-v3 participant for an already selected mixed recipient and month", () => {
    const current = f.qualified[0]!.descriptor.ssa[0]!;
    const competing = createSsaMedicareParticipant({ householdId: household, personId: current.personId, payments: [], nativePayments: [current] });
    expect(() => runCompiledHouseholdProjection({ ...request, participants: [competing] })).toThrow(/overlaps the independently selected mixed/);
  });

  it.each(["v1", "v2"] as const)("refuses the actual legacy BANK %s whole-member-month lock", mode => {
    const authored = fixture.book.author("2026-06", [{ award: false, elected: [] }]);
    const cash = { ...unrelatedCash("2026-06-23"), incomes: [], expenses: [] };
    const kernel = compileHouseholdKernel({ ...request.compiled, cashFlowInput: cash }, f.context.simulationStart);
    const attached = attachMedicareBank({ kernel, asOf: civilDate(f.context.asOf.slice(0, 10)), request: authored.document.request,
      representations: [], confirmed: [], ...(mode === "v2" ? { version: "medicare-bank/v2" as const, irmaaPins: [] } : {}) });
    expect(attached.diagnostics).toEqual([]);
    expect(() => runCompiledHouseholdProjection({ ...request, compiled: attached.kernel.executable })).toThrow(/Legacy BANK inventory overlaps/);
  });

  it("refuses same-instant cash conflicts and injected participants before committing", () => {
    const ssa = f.qualified[0]!.descriptor.ssa[0]!;
    const compiled = { ...request.compiled, cashFlowInput: unrelatedCash(ssa.eventAt.slice(0, 10), ssa.bankAccountId) };
    for (const evaluate of [runCompiledHouseholdProjection, reference]) {
      const result = evaluate({ ...request, compiled });
      expect(result.periods).toHaveLength(0);
      expect(result.diagnostics.some(issue => /authenticated source ordering/.test(issue.message))).toBe(true);
      expect(canonicalSerialize(result.state)).toBe(openingSnapshot);
    }
    const forged = { ...f.participant };
    expect(() => runCompiledHouseholdProjection({ ...request, participants: [forged] })).toThrow(/exact owned/);
    const raw: HouseholdKernelParticipant = { id: "raw", version: "1", economicInputs: {}, prepare() {
      throw new Error("raw callback executed");
    } };
    expect(() => runCompiledHouseholdProjection({ ...request, participants: [raw] })).toThrow(/owned canonical participants/);
  });

  it.each([runCompiledHouseholdProjection, reference])("rolls back an entire period on a transient compact-source failure", evaluate => {
    const start = fixture.book.scopeMeter.compactReads;
    fixture.book.controls.runScopeFreshness = (reply, count) => count === start + 4
      ? { ...reply, publisherId: "foreign-owner" } : reply;
    const failed = evaluate(request);
    expect(failed.stoppedAt).toBe(dayStart("2026-07-01"));
    expect(failed.reachedThrough).toBe(dayStart("2026-07-01"));
    expect(failed.periods).toHaveLength(1);
    expect(keys(failed.state.medicareRouteDueCoverage)).toStrictEqual(ordered(f.qualified[0]!.expected.map(due => due.key)));
    expect(canonicalSerialize(f.opening)).toBe(openingSnapshot);
    delete fixture.book.controls.runScopeFreshness;
    expect(evaluate(request).reachedThrough).toBe(f.context.simulationEnd);
  });

  it("admits imported prior coverage under its original run and refuses a missing entire inherited month", () => {
    const previous = runCompiledHouseholdProjection(request);
    const nextRunId = runId(uuid(9800));
    const authored = fixture.book.author("2026-11", [{ award: false, elected: [] }], undefined, undefined, [], nextRunId);
    const context = createRunContext({ ...f.context, runId: nextRunId, simulationStart: previous.reachedThrough!, simulationEnd: dayStart("2026-12-01") });
    const descriptor = prepareMedicareRouteMonthDescriptor(authored.input).descriptor;
    const priorPublication = fixture.runs[0]!.publication;
    fixture.book.publishScope(nextRunId, [{ ...priorPublication, sourceId: `scope:${nextRunId}`, selection: {
      ...priorPublication.selection, runId: nextRunId, simulationStart: context.simulationStart, simulationEnd: context.simulationEnd,
      months: [{ monthKey: descriptor.monthKey, descriptorDigest: descriptor.digest }],
    } }]);
    const participant = createMixedMedicareRouteParticipant({ scope: readMedicareRouteRunScope(context).reference!, descriptors: [descriptor] });
    const inherited = createAuthoritativeState(previous.state);
    const compiled = { ...request.compiled, executionMonths: 1, reconciledOpeningState: inherited, participants: [participant] };
    expect(() => compileHouseholdKernel(compiled, context.simulationStart)).toThrow(/execution mode/);
    const kernel = compileHouseholdKernel(compiled, context.simulationStart, context);
    const summary = runHouseholdForecastSummary({ kernel, runContext: context });
    const independent = reference({ compiled, runContext: context });
    expect(keys(summary.state.medicareRouteMonths)).toStrictEqual(ordered([...keys(previous.state.medicareRouteMonths), descriptor.monthKey]));
    expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(independent.state));
    const artifact = createPortableHouseholdReplayArtifact(summary);
    expect(restorePortableHouseholdReplayArtifact(artifact).periods).toHaveLength(1);
    const older = dayStart("2025-12-01");
    fixture.book.publishScope(f.context.runId, [{ ...priorPublication, revisionId: "historical", knownAt: older, publishedAt: older }, priorPublication]);
    expect(() => restorePortableHouseholdReplayArtifact(structuredClone(artifact))).toThrow(/BASIS_MISMATCH/);
    fixture.book.publishScope(f.context.runId, [priorPublication]);
    const lost = f.qualified.at(-1)!.descriptor;
    const lostRows = Object.entries(inherited.medicareRouteDueCoverage!).filter(([, row]) => row.monthKey === lost.monthKey);
    const removed = new Set([medicareRouteMonthCommitmentKey(lost.monthKey, lost),
      ...lostRows.map(([key, row]) => medicareRouteDueCommitmentKey(key, row))]);
    const missing = createAuthoritativeState({ ...inherited,
      medicareRouteMonths: Object.fromEntries(Object.entries(inherited.medicareRouteMonths!).filter(([key]) => key !== lost.monthKey)),
      medicareRouteDueCoverage: Object.fromEntries(Object.entries(inherited.medicareRouteDueCoverage!).filter(([, row]) => row.monthKey !== lost.monthKey)),
      identities: { ...inherited.identities, externalIdempotencyKeys: inherited.identities.externalIdempotencyKeys.filter(id => !removed.has(id)) },
    });
    expect(() => compileHouseholdKernel({ ...compiled, reconciledOpeningState: missing }, context.simulationStart, context)).toThrow(/Missing inherited configured Medicare month/);
    fixture.book.publishScope(f.context.runId, [{ ...priorPublication, selection: { ...priorPublication.selection,
      months: priorPublication.selection.months.slice(0, -1) } }]);
    for (const observe of [observeAuthoritativeSourceHistory, requalifyD2SettlementReceiptHistory]) {
      for (const state of [summary.state, independent.state]) expect(() => observe(state, context)).toThrow(/scope changed/);
    }
    fixture.book.removeScope(f.context.runId);
    for (const observe of [observeAuthoritativeSourceHistory, requalifyD2SettlementReceiptHistory]) {
      for (const state of [summary.state, independent.state]) expect(() => observe(state, context)).toThrow(/scope changed/);
    }
  }, 30_000);
});

const book = fixture.book;
const month = book.author("2026-06", [
  { award: false, elected: ["part_a"], base: { part_a: "0" } },
  { award: false, elected: [] },
]);
const noElectionMonth = book.author("2026-07", [{ award: false, elected: [] }]);

const opening = () => createAuthoritativeState({ accounts: {
  [bank()]: { id: bank(), kind: "checking", ownerId: household, cash: money("10.17") },
} });
const at = (day: string) => instant(`${day}T00:00:00.000Z`);
const { input } = month;
const { asOf, dataCutoff, period } = input.reference.query;
const coordinates = { runId: input.runId, scenarioId: input.scenarioId, asOf, dataCutoff };
const inventoryKeys = [person(0), person(1)].map(member => medicareRouteInventoryKey(household, member, period.start));
const zeroKey = claimId(JSON.stringify(["medicare", household, person(0), "part_a", period.start]));

afterEach(() => {
  delete month.publishers.controls.route;
  month.reset();
});

describe("mixed Medicare nonmonetary staging", () => {
  it("commits the source-selected zero and both inventories without economic writes", () => {
    const { descriptor } = prepareMedicareRouteMonthDescriptor(input);
    const before = opening();
    const initial = canonicalSerialize(before);
    const first = stageMixedMedicareNonmonetaryDue(before, descriptor, {
      ...coordinates, key: inventoryKeys[0]!, eventAt: at(month.document.request.inventories[0]!.eventAt),
    });
    const second = stageMixedMedicareNonmonetaryDue(first, descriptor, {
      ...coordinates, key: inventoryKeys[1]!, eventAt: at(month.document.request.inventories[1]!.eventAt),
    });
    const after = stageMixedMedicareNonmonetaryDue(second, descriptor, {
      ...coordinates, key: zeroKey, eventAt: at("2026-06-03"),
    });
    const rows = after.medicareRouteDueCoverage!;
    expect(Object.keys(rows).sort()).toStrictEqual([...inventoryKeys, zeroKey].sort());
    expect(rows[zeroKey]).toMatchObject({ kind: "zero", claimId: zeroKey, eventAt: at("2026-06-03") });
    expect(rows[inventoryKeys[0]!]).toMatchObject({ kind: "inventory", personId: person(0) });
    expect(rows[inventoryKeys[1]!]).toMatchObject({ kind: "inventory", personId: person(1) });
    const noElection = rows[inventoryKeys[1]!]!;
    expect(noElection.kind === "inventory" && noElection.excluded.map(row => row.part).sort()).toStrictEqual([
      "advantage", "medigap", "part_a", "part_b", "part_d", "supplement",
    ]);
    expect(after.medicareRouteMonths![descriptor.monthKey]).toBe(first.medicareRouteMonths![descriptor.monthKey]);
    expect(rows[inventoryKeys[0]!]).toBe(first.medicareRouteDueCoverage![inventoryKeys[0]!]);
    expect(after.accounts[bank()]!.cash.equals(money("10.17"))).toBe(true);
    expect(Object.keys(after.liabilities)).toStrictEqual([]);
    expect(Object.keys(after.obligations)).toStrictEqual([]);
    expect(after.ssaMedicarePayments).toBeUndefined();
    expect(after.d2PostedTransactions).toBeUndefined();
    const { externalIdempotencyKeys, ...economicIdentities } = after.identities;
    expect(Object.values(economicIdentities).map(ids => [...ids])).toStrictEqual([[], [], [], []]);
    expect([...externalIdempotencyKeys].sort()).toStrictEqual([
      medicareRouteMonthCommitmentKey(descriptor.monthKey, descriptor),
      ...Object.entries(rows).map(([key, row]) => medicareRouteDueCommitmentKey(key, row)),
    ].sort());
    const frontier = { ...coordinates, simulationStart: at(period.start), committedThrough: at(period.endExclusive) };
    expect(() => assertMedicareRouteHistoryFrontier(second, before, [descriptor], frontier)).toThrow(/due coverage/);
    assertMedicareRouteHistoryFrontier(after, before, [descriptor], frontier);
    const july = prepareMedicareRouteMonthDescriptor({ ...noElectionMonth.input,
      runId: input.runId, scenarioId: input.scenarioId }).descriptor;
    const laterFrontier = { ...frontier, committedThrough: at(july.reference.query.period.endExclusive) };
    // Both observations have the same clock and the same committed opening
    // and closing economics. The configured scope supplies the distinction.
    assertMedicareRouteHistoryFrontier(after, before, [descriptor], laterFrontier);
    expect(() => assertMedicareRouteHistoryFrontier(after, before, [descriptor, july], laterFrontier)).toThrow(/due coverage/);
    expect(() => createIndexedExecutionState(after)).toThrow(/future execution mode/);
    expect(canonicalSerialize(before)).toBe(initial);
  });

  it("refuses rescheduled, duplicate and withdrawn source events atomically", () => {
    const { descriptor } = prepareMedicareRouteMonthDescriptor(input);
    const before = opening();
    const event = { ...coordinates, key: inventoryKeys[0]!, eventAt: at(month.document.request.inventories[0]!.eventAt) };
    expect(() => stageMixedMedicareNonmonetaryDue(before, descriptor, { ...event, eventAt: at("2026-06-30") })).toThrow();
    const after = stageMixedMedicareNonmonetaryDue(before, descriptor, event);
    const snapshot = canonicalSerialize(after);
    expect(() => stageMixedMedicareNonmonetaryDue(after, descriptor, event)).toThrow(/already has due coverage/);
    month.publishers.controls.route = () => undefined;
    expect(() => stageMixedMedicareNonmonetaryDue(after, descriptor, { ...coordinates, key: zeroKey, eventAt: at("2026-06-03") })).toThrow();
    expect(canonicalSerialize(after)).toBe(snapshot);
    expect(before.medicareRouteDueCoverage).toBeUndefined();
  });
});

describe("mixed Medicare portable configuration boundary", () => {
  it("owns the immutable portable shape and leaves scope admission to the independent reader", () => {
    const june = prepareMedicareRouteMonthDescriptor(input).descriptor;
    const july = prepareMedicareRouteMonthDescriptor({ ...noElectionMonth.input,
      runId: input.runId, scenarioId: input.scenarioId }).descriptor;
    const scope = { version: medicareRouteRunScopeVersion, publisherId: june.reference.publisherId,
      sourceId: "unpublished-scope", revisionId: "v1", selectedDigest: june.digest,
      historyDigest: june.reference.historyDigest, query: { runId: input.runId, asOf, dataCutoff } } as const;
    const descriptors = [july, june];
    const participant = createMixedMedicareRouteParticipant({ scope, descriptors });
    const encoded = portableHouseholdParticipant(participant);
    descriptors.pop();
    const restored = restoreHouseholdParticipant(encoded);
    expect(isMixedMedicareAuthorityParticipant(restored)).toBe(true);
    expect(isMixedMedicareAuthorityParticipant({ ...restored })).toBe(false);
    expect(() => portableHouseholdParticipant({ ...restored })).toThrow(/unowned participant/);
    expect(encoded.economicInputs).toStrictEqual({ scope, descriptors: [june, july] });
    expect(Object.isFrozen(encoded.economicInputs)).toBe(true);
    expect(() => createMixedMedicareRouteParticipant({ scope, descriptors: [june, june] })).toThrow(/one descriptor/);
  });

  it("requalifies a no-election month at either proposed run identity with the same original", () => {
    const original = noElectionMonth.input;
    const first = prepareMedicareRouteMonthDescriptor(original);
    const second = prepareMedicareRouteMonthDescriptor({ ...original, runId: runId(uuid(944)), scenarioId: scenarioId(uuid(945)) });
    expect(first.descriptor.ssa).toStrictEqual([]);
    expect(first.descriptor.bank).toStrictEqual([]);
    expect(first.plan.excluded).toHaveLength(6);
    expect(second.descriptor.reference).toStrictEqual(first.descriptor.reference);
    expect(second.descriptor.digest).not.toBe(first.descriptor.digest);
    for (const { descriptor } of [first, second]) {
      const independentlyReconstructed = qualifyMedicareRouteMonthDescriptor(descriptor);
      expect(independentlyReconstructed.descriptor).toStrictEqual(descriptor);
    }
  });
});
