import { afterEach, describe, expect, it } from "vitest";
import type { HouseholdForecastPoint } from "../../../../src/application/householdProjection.js";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";
import { calculationTraceId } from "../../../../src/lineage/index.js";
import { cloneAuthoritativeState, createAuthoritativeState, indexHouseholdMedicareFrontier, qualifyHouseholdMedicareRunScope } from "../../../../src/state/index.js";
import { canonicalSerialize, createInputFingerprint, createRunContext, runId, scenarioId,
  type RunContext } from "../../../../src/simulation/run.js";
import { compileHouseholdKernel } from "../../../../src/simulation/r3/compiledHousehold.js";
import { runHouseholdForecastSummary } from "../../../../src/simulation/householdExecution.js";
import { prepareMixedMedicareOperations } from "../../../../src/simulation/d2/integration/medicareRoutes/execution.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { irmaaOriginalDigest } from "../../../../src/simulation/d2/health/medicare/originalBinding/index.js";
import { createMixedMedicareRouteParticipant, medicareRouteRunScopeVersion as version,
  prepareMedicareRouteMonthDescriptor, readMedicareRouteRunScope, registerMedicareRouteOriginalProvider,
  type MedicareRouteRunScopeOriginal } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { instant } from "../../../../src/time/index.js";
import { money, USD } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { bank, household, payable, uuid } from "../medicareBank/scenario.js";
import { nativeMonthBook } from "./nativeMonthScenario.js";
import { cutoff, observation, published } from "./scenario.js";

const at = (day: string) => instant(`${day}T00:00:00.000Z`);
const mixedRun = runId(uuid(910)), subsetRun = runId(uuid(911)), ordinaryRun = runId(uuid(912));
const actualRun = runId(uuid(913));
const book = nativeMonthBook({ commonRunId: mixedRun, publishRunScopes: true });
const june = book.author("2026-06", [{ award: false, elected: [] }]);
const july = book.author("2026-07", [{ award: false, elected: [] }]);
const august = book.author("2026-08", undefined, undefined, undefined, [], actualRun);
book.install();

const context = createRunContext({
  runId: mixedRun, scenarioId: june.input.scenarioId, baseCurrency: USD,
  simulationStart: at("2026-06-01"), simulationEnd: at("2026-08-01"), asOf: cutoff, dataCutoff: cutoff,
});
const subset = createRunContext({ ...context, runId: subsetRun });
const ordinary = createRunContext({ ...context, runId: ordinaryRun });
const actual = createRunContext({ ...context, runId: actualRun, simulationStart: at("2026-08-01"), simulationEnd: at("2026-09-01") });

// The fixture publisher computes its no-election commitments from the source
// document and the published canonical format, before calling the consumer.
function noElectionCommitment(month: typeof june, run: RunContext) {
  const { reference } = month.input;
  const excluded = month.document.request.inventories.flatMap(member => member.parts.flatMap(part =>
    part.status === "excluded" ? [{ personId: member.personId, part: part.part,
      reason: part.reason, sourceId: part.source.ruleSnapshotId }] : []))
    .sort((a, b) => a.personId.localeCompare(b.personId) || a.part.localeCompare(b.part));
  const plan = { version: "medicare-route-event-plan/v1", original: reference, runId: run.runId,
    evidenceTier: "conditional", committed: false, postable: false,
    netCashCoverage: "incomplete", taxEffectsCoverage: "incomplete", householdTotal: money("0"),
    ssa: [], bank: [], zero: [], excluded };
  const monthKey = JSON.stringify(["medicare-month", household, reference.query.period.start]);
  const facts = { version: "medicare-route-month/v1", monthKey, reference, runId: run.runId,
    scenarioId: run.scenarioId, eventPlanDigest: irmaaOriginalDigest({ domain: plan.version, facts: plan }), ssa: [], bank: [] };
  return { monthKey, descriptorDigest: irmaaOriginalDigest({ domain: facts.version, orderedDescriptor: canonicalSerialize(facts) }) };
}

function publication(run: RunContext, selected: readonly (typeof june)[]): MedicareRouteRunScopeOriginal {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = run;
  return { version, sourceId: `scope:${runId}`, revisionId: "v1", issuer: "synthetic-run-scope",
    publishedAt: published, knownAt: published, status: "active", selection: { runId, scenarioId, householdId: household,
      asOf, dataCutoff, simulationStart, simulationEnd, baseCurrency: "USD",
      months: selected.map(month => noElectionCommitment(month, run)) } };
}
const complete = publication(context, [june, july]);
const juneOnly = publication(subset, [june]);
book.publishScope(mixedRun, [complete]);
book.publishScope(subsetRun, [juneOnly]);
const augustSelected = prepareMedicareRouteMonthDescriptor(august.input).descriptor;
const actualScope = publication(actual, []);
const augustPublication = { ...actualScope, selection: { ...actualScope.selection, months: [
  { monthKey: augustSelected.monthKey, descriptorDigest: augustSelected.digest },
] } };
book.publishScope(actualRun, [augustPublication]);

const reconstruct = (run: RunContext, month: typeof june) => prepareMedicareRouteMonthDescriptor({
  ...month.input, runId: run.runId, scenarioId: run.scenarioId,
}).descriptor;
const configuration = (run: RunContext, selected: readonly (typeof june)[]) => ({
  scope: readMedicareRouteRunScope(run).reference!,
  descriptors: selected.map(month => reconstruct(run, month)),
});

afterEach(() => {
  delete book.controls.runScope;
  delete book.controls.runScopeFreshness;
  book.publishScope(mixedRun, [complete]);
  book.publishScope(subsetRun, [juneOnly]);
  book.publishScope(actualRun, [augustPublication]);
});

describe("independently published Medicare run selection", () => {
  it("qualifies all selected months and allows a separately published subset in a different run", () => {
    const full = configuration(context, [july, june]);
    const participant = createMixedMedicareRouteParticipant(full);
    const admitted = qualifyHouseholdMedicareRunScope(context, [participant], household);
    expect(admitted.configuration?.descriptors.map(month => month.digest)).toStrictEqual(
      complete.selection.months.map(month => month.descriptorDigest));
    admitted.verify();
    qualifyHouseholdMedicareRunScope(subset, [createMixedMedicareRouteParticipant(configuration(subset, [june]))]).verify();
    const omitJuly = createMixedMedicareRouteParticipant({ ...full, descriptors: [reconstruct(context, june)] });
    expect(() => qualifyHouseholdMedicareRunScope(context, [omitJuly])).toThrow(/complete published selection/);
    const addJuly = createMixedMedicareRouteParticipant(configuration(subset, [june, july]));
    expect(() => qualifyHouseholdMedicareRunScope(subset, [addJuly])).toThrow(/complete published selection/);
    expect(() => qualifyHouseholdMedicareRunScope(context, [{ ...participant }])).toThrow(/exact owned/);
  });

  it("rejects foreign run and scenario identities even when each no-election month is independently reconstructible", () => {
    const original = configuration(context, [june, july]);
    const foreignRun = createRunContext({ ...context, runId: runId(uuid(997)), scenarioId: scenarioId(uuid(998)) });
    const foreign = [reconstruct(foreignRun, june), reconstruct(foreignRun, july)];
    expect(foreign.every(month => month.ssa.length === 0 && month.bank.length === 0)).toBe(true);
    const participant = createMixedMedicareRouteParticipant({ ...original, descriptors: foreign });
    expect(() => qualifyHouseholdMedicareRunScope(foreignRun, [participant])).toThrow(/independently published/);
    expect(() => qualifyHouseholdMedicareRunScope(context, [participant])).toThrow(/complete published selection/);
    expect(() => readMedicareRouteRunScope({ ...context, scenarioId: foreignRun.scenarioId })).toThrow(/exact original run/);
    expect(() => readMedicareRouteRunScope({ ...context, simulationEnd: at("2026-07-01") })).toThrow(/exact original run/);
  });

  it("checks due coverage from the full original scope as an incremental prefix advances", () => {
    const participant = createMixedMedicareRouteParticipant(configuration(context, [june, july]));
    const opening = createAuthoritativeState();
    const frontier = indexHouseholdMedicareFrontier(context, opening, [participant])!;
    const junePeriod = { start: context.simulationStart, end: at("2026-07-01") };
    const julyPeriod = { start: junePeriod.end, end: context.simulationEnd };
    const commitInventory = (state: typeof opening, period: typeof junePeriod) => {
      const operations = prepareMixedMedicareOperations(frontier, context, period, "detail").operations;
      expect(operations).toHaveLength(1);
      const [operation] = operations;
      expect(operation!.descriptor).toMatchObject({ operationClass: "medicare_routes:inventory", resourceAccesses: [], dependsOn: [] });
      expect(() => operation!.execute({ state: createAuthoritativeState({ ...state }), primitiveState: {} }, new Map()))
        .toThrow(/outside its admitted period ancestry/);
      const result = operation!.execute({ state, primitiveState: {} }, new Map());
      expect(result.facts).toStrictEqual({});
      return result.state;
    };
    const juneClosing = commitInventory(opening, junePeriod);
    frontier.advance(opening, juneClosing, junePeriod);
    frontier.assertPrefix(juneClosing, junePeriod.end);
    expect(() => frontier.assertPrefix(juneClosing, julyPeriod.end)).toThrow(/due coverage/);
    const julyClosing = commitInventory(juneClosing, julyPeriod);
    expect(() => frontier.assertPrefix(julyClosing, junePeriod.end)).toThrow(/Future or unconfigured/);
    const committed = canonicalSerialize(juneClosing);
    const fullReads = book.scopeMeter.reads;
    book.controls.runScopeFreshness = () => undefined;
    expect(() => frontier.advance(juneClosing, julyClosing, julyPeriod)).toThrow(/scope freshness observation/);
    book.publishScope(mixedRun, [{ ...complete, selection: { ...complete.selection, months: complete.selection.months.slice(0, 1) } }]);
    delete book.controls.runScopeFreshness;
    expect(() => frontier.advance(juneClosing, julyClosing, julyPeriod)).toThrow(/freshness differs/);
    expect(canonicalSerialize(juneClosing)).toBe(committed);
    book.publishScope(mixedRun, [complete]);
    frontier.advance(juneClosing, julyClosing, julyPeriod);
    expect(book.scopeMeter.reads).toBe(fullReads);
    frontier.assertPrefix(julyClosing, julyPeriod.end);
    expect(Object.keys(julyClosing.medicareRouteDueCoverage!)).toHaveLength(2);
    expect(julyClosing.d2PostedTransactions).toBeUndefined();
    expect(opening.medicareRouteDueCoverage).toBeUndefined();
  });

  it("reconstructs a due-free month at an original partial window when inheriting and restoring the archive", () => {
    const partial = createRunContext({ ...context, runId: runId(uuid(914)), simulationStart: at("2026-06-02") });
    book.publishScope(partial.runId, [publication(partial, [june, july])]);
    const opening = createAuthoritativeState({ accounts: {
      [bank(0)]: { id: bank(0), kind: "checking", ownerId: household, cash: money("120") },
      [bank(4)]: { id: bank(4), kind: "checking", ownerId: household, cash: money("17.39") },
    }, liabilities: { [payable("part_d")]: { id: payable("part_d"), balance: money("0") } } });
    const partialFrontier = indexHouseholdMedicareFrontier(partial, opening,
      [createMixedMedicareRouteParticipant(configuration(partial, [june, july]))])!;
    const junePeriod = { start: partial.simulationStart, end: at("2026-07-01") };
    const juneClosing = cloneAuthoritativeState(opening);
    expect(partialFrontier.events(junePeriod)).toEqual([]);
    partialFrontier.advance(opening, juneClosing, junePeriod);
    const julyPeriod = { start: junePeriod.end, end: partial.simulationEnd };
    const inventory = prepareMixedMedicareOperations(partialFrontier, partial, julyPeriod, "detail").operations[0]!;
    const julyClosing = inventory.execute({ state: juneClosing, primitiveState: {} }, new Map()).state;
    partialFrontier.advance(juneClosing, julyClosing, julyPeriod);
    expect(Object.keys(julyClosing.medicareRouteMonths!)).toEqual([reconstruct(partial, july).monthKey]);
    const kernel = compileHouseholdKernel({ reconciledOpeningState: julyClosing, reconciledPrimitiveState: {},
      executionMonths: 1, scenarioIdentity: actual.scenarioId, scenarioBindings: {},
      participants: [createMixedMedicareRouteParticipant(configuration(actual, [august]))],
    }, actual.simulationStart, actual);
    const result = runHouseholdForecastSummary({ kernel, runContext: actual });
    const artifact = createPortableHouseholdReplayArtifact(result);
    expect(restorePortableHouseholdReplayArtifact(artifact).periods).toEqual(result.periods);
    const encoded = artifact.encoded.replace('"inheritedMedicareAddresses"', '"omittedAddress"');
    expect(encoded).not.toBe(artifact.encoded);
    expect(() => restorePortableHouseholdReplayArtifact({ ...artifact, encoded,
      integrity: createInputFingerprint({ runContext: actual, openingState: encoded }),
    })).toThrow(/BASIS_MISMATCH/);
  }, 30_000);

  it.each([
    ["120", "detail", "bank_paid", "0", "120", "0"],
    ["119.99", "summary", "bank_unfunded", "119.99", "0", "120"],
  ] as const)("prepares selected actual SSA and BANK work from %s opening BANK cash in %s", (cash, tier, bankKind, closing, paid, owing) => {
    const input = configuration(actual, [august]);
    const period = { start: actual.simulationStart, end: actual.simulationEnd };
    const opening = createAuthoritativeState({ accounts: {
      [bank(0)]: { id: bank(0), kind: "checking", ownerId: household, cash: money(cash) },
      [bank(4)]: { id: bank(4), kind: "checking", ownerId: household, cash: money("17.39") },
    }, liabilities: { [payable("part_d")]: { id: payable("part_d"), balance: money("0") } } });
    const frontier = indexHouseholdMedicareFrontier(actual, opening, [createMixedMedicareRouteParticipant(input)])!;
    const prepared = prepareMixedMedicareOperations(frontier, actual, period, tier);
    const sorted = [...prepared.operations].sort((left, right) =>
      left.descriptor.sequencingInstant.localeCompare(right.descriptor.sequencingInstant));
    expect(sorted).toHaveLength(3);
    let state = opening;
    for (const work of sorted) {
      const step = work.execute({ state, primitiveState: {} }, new Map());
      state = step.state;
      const facts = step.facts.cash ?? step.facts.summary?.cash;
      if (work.descriptor.operationClass === "medicare_routes:ssa") {
        expect(facts?.recurringIncomeRecognized.equals(money("1500"))).toBe(true);
        expect(facts?.recurringExpenseRecognized.equals(money("80"))).toBe(true);
        expect(facts?.expenseCashSettlement.equals(money("0"))).toBe(true);
      } else if (work.descriptor.operationClass === "medicare_routes:bank") {
        expect(facts?.recurringExpenseRecognized.equals(money("120"))).toBe(true);
        expect(facts?.expenseCashSettlement.equals(money(paid))).toBe(true);
        expect(facts?.outstandingExpenseObligations.equals(money(owing))).toBe(true);
      }
    }
    frontier.advance(opening, state, period);
    expect(state.accounts[bank(0)]!.cash.equals(money(closing))).toBe(true);
    expect(state.accounts[bank(4)]!.cash.equals(money("1437.39"))).toBe(true);
    expect(Object.values(state.medicareRouteDueCoverage!).map(row => row.kind).sort()).toStrictEqual([bankKind, "inventory", "ssa"].sort());
    const payment = Object.values(state.ssaMedicarePayments!)[0]!;
    expect(payment.version).toBe("ssa-medicare-payment/v4");
    expect(payment.netBank.equals(money("1420"))).toBe(true);
    expect(payment.transaction.legs.map(leg => [leg.type, leg.posting, leg.amount.amount.toString()])).toStrictEqual([
      ["cash", "debit", "1420"], ["expense", "debit", "80"], ["income", "credit", "1500"],
    ]);
  });

  it("rejects forged owner, revision and digest, a second registration, and invalid observation boundaries", () => {
    const original = configuration(context, [june, july]);
    for (const change of [{ publisherId: july.publishers.route.publisherId }, { revisionId: "other" },
      { selectedDigest: original.scope.historyDigest }, { query: { ...original.scope.query, ...observation } }]) {
      const participant = createMixedMedicareRouteParticipant({ ...original, scope: { ...original.scope, ...change } });
      expect(() => qualifyHouseholdMedicareRunScope(context, [participant])).toThrow(/independently published/);
    }
    const participant = createMixedMedicareRouteParticipant(original);
    expect(() => qualifyHouseholdMedicareRunScope(context, [participant], uuid(995))).toThrow(/household/);
    expect(() => readMedicareRouteRunScope({ ...context, ...observation })).toThrow(/exact original run/);
    expect(() => registerMedicareRouteOriginalProvider({ publisherId: "second-designated-owner",
      readOriginals: () => undefined, readRunScope: () => undefined })).toThrow(/duplicate designated/);
  });

  it("rechecks pinned history at release and distinguishes withdrawal or unavailable inventory from absence", () => {
    const participant = createMixedMedicareRouteParticipant(configuration(context, [june, july]));
    const admitted = qualifyHouseholdMedicareRunScope(context, [participant]);
    const absent = qualifyHouseholdMedicareRunScope(ordinary, []);
    absent.verify();
    expect(() => qualifyHouseholdMedicareRunScope(context, [])).toThrow(/requires mixed Medicare mode/);
    book.controls.runScope = () => undefined;
    expect(() => absent.verify()).toThrow(/complete Medicare run scope inventory/);
    expect(() => admitted.verify()).toThrow(/complete Medicare run scope inventory/);
    delete book.controls.runScope;
    const later = readMedicareRouteRunScope(context, observation);
    book.publishScope(mixedRun, [complete, { ...complete, revisionId: "v2", status: "withdrawn",
      knownAt: at("2026-02-01"), publishedAt: at("2026-02-01") }]);
    expect(() => later.verify()).toThrow(/withdrawn/);
    book.publishScope(mixedRun, [{ ...complete, selection: { ...complete.selection, months: juneOnly.selection.months } }]);
    expect(() => admitted.verify()).toThrow(/scope changed/);
  });

  it("pins all visible revisions and refuses malformed or inconsistent compact observations", () => {
    const initial = { ...complete, revisionId: "prior", publishedAt: at("2025-11-01"), knownAt: at("2025-11-01") };
    book.publishScope(mixedRun, [initial, complete]);
    const participant = createMixedMedicareRouteParticipant(configuration(context, [june, july]));
    const admitted = qualifyHouseholdMedicareRunScope(context, [participant]);
    expect(() => admitted.verifyFreshness()).not.toThrow();
    const reads = book.scopeMeter.reads;
    book.publishScope(mixedRun, [{ ...initial, selection: { ...initial.selection, months: initial.selection.months.slice(0, 1) } }, complete]);
    expect(() => admitted.verifyFreshness()).toThrow(/freshness differs/);
    expect(book.scopeMeter.reads).toBe(reads);
    expect(() => admitted.verify()).toThrow(/scope changed/);
    book.publishScope(mixedRun, [initial, complete]);
    book.controls.runScopeFreshness = reply => Object.freeze({ ...reply, checkedAt: observation.asOf });
    expect(() => qualifyHouseholdMedicareRunScope(context, [participant])).toThrow(/freshness differs/);
    expect(() => admitted.verify()).toThrow(/freshness differs/);
    book.controls.runScopeFreshness = reply => Object.freeze({ ...reply, status: "absent", sourceId: null, revisionId: null });
    expect(() => admitted.verifyFreshness()).toThrow(/freshness differs/);
    book.controls.runScopeFreshness = reply => Object.freeze({ ...reply, extra: true });
    expect(() => admitted.verifyFreshness()).toThrow(/exact Medicare run scope data fields/);
    delete book.controls.runScopeFreshness;
    book.publishScope(mixedRun, [initial, complete, { ...complete, revisionId: "withdrawn", status: "withdrawn",
      publishedAt: at("2025-12-20"), knownAt: at("2025-12-20") }]);
    expect(() => admitted.verifyFreshness()).toThrow(/freshness differs/);
    expect(() => admitted.verify()).toThrow(/withdrawn/);
  });

  it("refuses same-run legacy replay with every mixed field absent and recomputed integrity", () => {
    const kernel = compileHouseholdKernel({
      reconciledOpeningState: createAuthoritativeState(), reconciledPrimitiveState: {},
      scenarioIdentity: ordinary.scenarioId, executionMonths: 2, scenarioBindings: {},
    }, ordinary.simulationStart);
    const forecast = runHouseholdForecastSummary({ kernel, runContext: ordinary });
    const artifact = createPortableHouseholdReplayArtifact(forecast, true);
    expect(restorePortableHouseholdReplayArtifact(artifact).runMetadata.runId).toBe(ordinaryRun);
    // Ordinary v3 is an un-compacted graph. Replace both RunContext and RunMetadata IDs.
    const encoded = artifact.encoded.replaceAll(ordinaryRun, mixedRun);
    expect(encoded).not.toBe(artifact.encoded);
    const forged = { ...artifact, encoded, integrity: createInputFingerprint({ runContext: context, openingState: encoded }) };
    expect(() => restorePortableHouseholdReplayArtifact(forged)).toThrow(/BASIS_MISMATCH/);
    expect(() => runHouseholdForecastSummary({ kernel, runContext: context })).toThrow(/requires mixed Medicare mode/);
    const { start, end } = forecast.periods[0]!.period;
    const fingerprint = `household:replay:${forecast.runMetadata.inputFingerprint}:${start}:${end}`;
    const zero = { currency: "USD", amount: "0" };
    const point: HouseholdForecastPoint = {
      periodStart: start, periodEnd: end, cash: zero, investmentValue: zero,
      assets: zero, totalAssets: zero, liabilities: zero, totalLiabilities: zero, netWorth: zero,
      debtPrincipalReduction: zero, statementIncome: zero, statementExpenses: zero, gains: zero,
      operatingCashFlow: zero, investingCashFlow: zero, financingCashFlow: zero,
      investmentContributionPrincipal: zero, fees: zero, unrealizedGain: zero,
      debtBalances: [], liquidityShortfalls: [], traceIds: [fingerprint],
      traceRefs: [{ traceId: calculationTraceId(fingerprint), replayArtifact: { start, end } }],
    };
    const request = { operation: "monthly_evidence" as const, requestId: 1, startIndex: 0, liabilityId: "",
      fingerprint, points: [point], source: { basis: artifact, model: createSyntheticPersonalDraft() } };
    const clock = { now: () => 0 };
    const worker = executeForecastWorkerRequest(request, clock);
    expect(worker).toMatchObject({ outcome: "result", sourceIdentityMatched: true });
    expect(executeForecastWorkerRequest({ ...request, source: { ...request.source, basis: forged } }, clock))
      .toMatchObject({ outcome: "error", sourceIdentityMatched: false });
    // Change the designated inventory during the real worker's final release.
    let projected = false;
    try {
      const revoked = executeForecastWorkerRequest(request, clock, progress => {
        if (progress.outcome === "progress" && progress.phase === "projected") {
          projected = true;
          book.publishScope(ordinaryRun, [publication(ordinary, [june, july])]);
        }
      });
      expect(projected).toBe(true);
      expect(revoked).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
      expect("detail" in revoked).toBe(false);
      expect(() => restorePortableHouseholdReplayArtifact(artifact)).toThrow(/BASIS_MISMATCH/);
    } finally {
      book.removeScope(ordinaryRun);
    }
  });
});
