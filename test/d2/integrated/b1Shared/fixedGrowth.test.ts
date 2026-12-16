import { serialize } from "node:v8";
import { expect, it } from "vitest";
import { compileLiabilities } from "../../../../src/application/compiler/liabilities.js";
import { compileHouseholdKernelForRun, restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { householdEvidenceProof, type ReplayRestoreMeasurement } from "../../../../src/application/mortgageChartData.js";
import { generatedOccurrenceKey } from "../../../../src/identity/index.js";
import { registerConsumerDebtPublisher } from "../../../../src/simulation/d2/integration/b1Shared/originals.js";
import type { BoundFixedLoanSource, ConsumerDebtOriginalQuery, ConsumerDebtSourceBinding } from "../../../../src/simulation/d2/integration/b1Shared/references.js";
import { householdReplayCheckpointSelection, replayHouseholdForecastWindow, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import type { ReplayRestoreObserver } from "../../../../src/simulation/r3/replayArtifact.js";
import { canonicalSerialize, createInputFingerprint, createRunContext } from "../../../../src/simulation/run.js";
import { instant, utcMonthlyPeriods } from "../../../../src/time/index.js";
import { money, USD } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { packedReplayMeasurements, workerRequest } from "./workerFixture.js";

const expected = {
  1: { cash: "1990", principal: "230" },
  12: { cash: "1880", principal: "120" },
  24: { cash: "1760", principal: "0" },
};

function fixedFixture(months: 1 | 12 | 24, unstableBank?: "optimized detail" | "optimized summary" | "reference") {
  const base = workerRequest(months, true, { start: "2026-01-01", balance: "240", observeAtEnd: false });
  const baseCompiler = base.request.compiler.liabilities!;
  const original = baseCompiler.consumerDebtSources![0]!;
  const binding: ConsumerDebtSourceBinding = { ...original, family: "auto", issuerId: "synthetic-auto-servicer",
    issuerAccountId: "24-payment-contract", issuer: { ...original.issuer, publisherId: `fixed-growth-issuer-${unstableBank ?? months}` },
    bank: { ...original.bank, publisherId: `fixed-growth-bank-${unstableBank ?? months}` } };
  const model = { ...base.model, objects: { ...base.model.objects,
    Liability: [{ ...(base.model.objects.Liability?.[0] as object), liability_type: "auto", interest_rate: "0", rate_type: "fixed",
      origination_date: "2026-01-01" }] as never } };
  const liabilityRequest = { ...baseCompiler, consumerDebtSources: [binding], executionProfiles: [{
    liabilityId: binding.liabilityId, kind: "vs4_fixed_monthly_fully_amortizing" as const, totalPayments: 24,
    paymentAnchor: "2026-01-15", fundingAccountId: binding.bankAccountId, settlementPriority: 0, openingContractStatus: "current" as const,
  }] };
  const request = { ...base.request, compiler: { ...base.request.compiler, liabilities: liabilityRequest } };
  const preview = compileLiabilities(model, liabilityRequest);
  if (preview.status !== "compiled") throw new Error(JSON.stringify(preview.diagnostics));
  const loan = preview.value.input.loans[0]!;
  const start = instant("2026-01-01T00:00:00.000Z"), end = instant(`${baseCompiler.simulationEnd}T00:00:00.000Z`);
  const run = { runId: request.runIdentity as BoundFixedLoanSource["run"]["runId"],
    scenarioId: binding.scenarioId as BoundFixedLoanSource["run"]["scenarioId"], simulationStart: start, simulationEnd: end, asOf: start, dataCutoff: start };
  const revision = { status: "active" as const, revisionId: "1", effectiveFrom: start, effectiveUntil: end,
    publishedAt: instant("2025-12-26T16:00:00.000Z"), knownAt: instant("2025-12-26T17:00:00.000Z") };
  const reference: BoundFixedLoanSource = { version: "fixed-loan-original-reference/v2", publisherId: binding.issuer.publisherId,
    lenderId: binding.issuerId, lenderAccountId: binding.issuerAccountId, contractSourceId: binding.issuer.locator, binding, run };
  const contractHistory = [{ ...revision, original: { reference, householdId: binding.householdId, borrowerId: binding.personId,
    legalOwnerId: binding.legalOwnerId, loanId: loan.id, principalLiabilityId: loan.principalLiabilityId, debtFamily: "auto",
    interestPayableLiabilityId: loan.interestPayableLiabilityId, originalPrincipal: money("240"), annualRate: loan.annualRate,
    totalPayments: 24, paymentSchedule: loan.paymentSchedule } }];
  const dates = utcMonthlyPeriods(start, months).map(period => instant(`${period.start.slice(0, 7)}-15T00:00:00.000Z`));
  const originals = new Map(dates.map(eventAt => {
    const key = generatedOccurrenceKey({ scenarioId: run.scenarioId, primitiveInstanceId: loan.primitiveIds.schedule,
      scheduledAt: eventAt, semanticEffectType: "liability-payment", economicTargetId: loan.principalLiabilityId });
    const issuer = { contractHistory, paymentHistory: [{ ...revision, original: {
      sourceId: `fixed-installment-${eventAt}`, contractSourceId: binding.issuer.locator, eventAt, taxYear: Number(eventAt.slice(0, 4)),
      contractualPayment: money("10"), currentInterest: money("0"), interestDue: money("0"), principalDue: money("10"),
      bank: { publisherId: binding.bank.publisherId, sourceId: binding.bank.locator, accountId: binding.bankAccountId },
    } }] };
    const bank = { householdId: binding.householdId, personId: binding.personId, accountId: binding.bankAccountId,
      accountOwnerId: binding.legalOwnerId, accountKind: "checking", authorization: { authorizationId: key,
        eventId: `liability-required:${loan.id}:${key}`, eventAt, amount: money("10"), direction: "debit" } };
    return [eventAt, { issuer, bank }] as const;
  }));
  let withdrawn = false;
  const reads = { issuer: 0, bank: 0 };
  const permissions: { query: ConsumerDebtOriginalQuery; authorizationId?: string }[] = [];
  for (const kind of ["issuer", "bank"] as const) registerConsumerDebtPublisher({ kind, publisherId: binding[kind].publisherId, read: query => {
    reads[kind]++;
    const data = originals.get(query.eventAt);
    if (!data || query.run.runId !== run.runId || query.run.asOf !== run.asOf || query.run.dataCutoff !== run.dataCutoff ||
        query.run.simulationStart !== run.simulationStart || query.run.simulationEnd !== run.simulationEnd ||
        (withdrawn && query.eventAt === instant("2026-01-15T00:00:00.000Z")) ||
        (kind === "bank" && data.bank.authorization.eventId !== query.bankEvent?.eventId)) return undefined;
    if (kind === "bank" && unstableBank) {
      const qualified = permissions.length === 0;
      permissions.push({ query, ...(qualified ? { authorizationId: data.bank.authorization.authorizationId } : {}) });
      if (!qualified) return undefined;
    }
    return { version: "b1-debt-original-inventory/v1", kind, query, checkedAt: start, completeThrough: start, completeness: "complete",
      revisions: [{ ...revision, original: data[kind] }] };
  } });
  return { message: { ...base, model, request, fingerprint: calculationFingerprint("baseline_forecast", model, request) }, reads, run, permissions,
    originalBytes: serialize([...originals.values()]).byteLength, withdraw: () => { withdrawn = true; } };
}

it.each(["optimized detail", "optimized summary", "reference"] as const)("retains first fixed-loan BANK sequence observation in %s", engine => {
  const { message: { model, request }, run, permissions } = fixedFixture(1, engine);
  const runContext = createRunContext({ ...run, baseCurrency: USD });
  const compiled = compileHouseholdKernelForRun(model, request.compiler, runContext);
  if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
  const { kernel, executable } = compiled.value;
  const result = engine === "reference" ? runReference({ compiled: executable, runContext })
    : engine === "optimized detail" ? runHouseholdKernel({ kernel, runContext, resultTier: "detail" }) : runHouseholdKernel({ kernel, runContext });
  expect(permissions).toHaveLength(2);
  expect(permissions[0]!.authorizationId).toEqual(expect.any(String));
  expect(permissions[1]!.authorizationId).toBeUndefined();
  expect(permissions[1]!.query).toEqual(permissions[0]!.query);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: "error", code: "FIXED_LOAN_ORIGINAL_CHANGED",
    entityType: "fixed_loan_original", message: "Source original changed during execution or since replay admission" }));
  expect(result.periods).toEqual([]);
  expect(result.stoppedAt).toBe(run.simulationStart);
  expect(canonicalSerialize(result.state)).toBe(canonicalSerialize(executable.reconciledOpeningState));
  expect(canonicalSerialize(result.primitiveState)).toBe(canonicalSerialize(executable.reconciledPrimitiveState));
});

it.each([1, 12, 24] as const)("transports and cold-replays %i distinct compiled fixed-loan installments", months => {
  const fixture = fixedFixture(months);
  const response = executeForecastWorkerRequest(fixture.message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
  const { points } = response.result;
  expect(points).toHaveLength(months);
  expect(points.at(-1)).toMatchObject({ cash: { amount: expected[months].cash }, liabilities: { amount: expected[months].principal } });
  const basis = householdEvidenceProof(points)!;
  expect(fixture.reads.issuer).toBeLessThan(40 * months);
  expect(fixture.reads.bank).toBeLessThan(40 * months);
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const { graph, key, sizes } = packedReplayMeasurements(basis.encoded);
  const componentBytes = {
    ...sizes, evidence: bytes(basis), workerRecords: serialize(response.records).byteLength,
    diagnosticCatalogs: bytes(response.result.diagnosticCatalogs), points: serialize(points).byteLength,
  };
  expect(serialize(response).byteLength, JSON.stringify(componentBytes)).toBeLessThan(32_000 + 14_000 * months);
  expect(bytes(basis), JSON.stringify(componentBytes)).toBeLessThan(24_000 + 10_000 * months);
  expect(fixture.originalBytes).toBeLessThan(10_000 + 2500 * months);
  expect(response.records.some(record => (record.resources?.structuralCounters?.fixedLoanPostingsValidated ?? 0) >= months)).toBe(true);
  const wire = structuredClone(basis);
  const checkpointEntry = graph.wire.d[1].o.find(([name]) => key(name) === "checkpoints")!;
  const checkpointCount = months === 24 ? 1 : 0;
  const measurements: ReplayRestoreMeasurement[] = [];
  const observer: ReplayRestoreObserver = {
    now: () => performance.now(),
    includeCheckpointBytes: true,
    record: measurement => { measurements.push(measurement); },
  };
  const restored = restoreHouseholdForecastEvidence(wire, fixture.message.model, observer);
  expect(restoreHouseholdForecastEvidence(wire, fixture.message.model, observer)).toBe(restored);
  expect(measurements).toHaveLength(2);
  const [cold, warm] = measurements;
  expect(cold).toMatchObject({ cache: "cold", serializedCheckpointBytes: bytes(checkpointEntry[1]), checkpointCount,
    materializedCheckpointStates: checkpointCount });
  expect(warm).toMatchObject({ cache: "warm", checkpointCount, materializedCheckpointStates: 0 });
  expect(warm).not.toHaveProperty("serializedCheckpointBytes");
  expect(warm).not.toHaveProperty("checkpointFullStateMaterializations");
  expect(householdReplayCheckpointSelection(restored, restored.periods.at(-1)!.period.start))
    .toMatchObject({ checkpointCount, selectedCheckpointIndex: checkpointCount - 1 });
  console.info("Fixed-loan packed checkpoint bytes", { months, checkpointCount, bytes: cold!.serializedCheckpointBytes });
  expect(() => restoreHouseholdForecastEvidence({ ...wire, encoded: wire.encoded.replace("2026-01-01", "2025-12-31") }, fixture.message.model)).toThrow();
  if (months === 1) {
    type RecordEntry = (typeof graph.wire.d[1]["o"])[number];
    const record = (value: unknown) => (value as { d: [number, { o: RecordEntry[] }] }).d[1].o;
    const entry = (entries: RecordEntry[], name: string) => entries.find(([candidate]) => key(candidate) === name)!;
    const restoreEncoded = (encoded: string, observation?: ReplayRestoreObserver) => restoreHouseholdForecastEvidence({
      ...wire, encoded, integrity: createInputFingerprint({ runContext: restored.replay.runContext, openingState: encoded }),
    }, fixture.message.model, observation);
    const legacyWire = JSON.stringify({ ...graph, graph: "b1-replay-graph/v1" }, (_key, value: unknown) => {
      if (value === null || typeof value !== "object") return value;
      if ("o" in value) return { t: ["record", value.o] };
      if ("a" in value) return { t: ["array", value.a] };
      if ("m" in value) return { t: ["money", value.m] };
      return value;
    });
    const legacyGraph = JSON.parse(legacyWire) as { wire: { d: [number, { t: [string, RecordEntry[]] }] } };
    const legacy = restoreEncoded(legacyWire, observer);
    expect(measurements.at(-1)).toMatchObject({ cache: "cold", serializedCheckpointBytes: bytes(entry(legacyGraph.wire.d[1].t[1], "checkpoints")[1]) });
    expect(replayHouseholdForecastWindow(legacy, legacy.periods[0]!.period).periods)
      .toEqual(replayHouseholdForecastWindow(restored, restored.periods[0]!.period).periods);
    const reject = (mutate: (copy: typeof graph, entries: RecordEntry[]) => void) => {
      const copy = structuredClone(graph);
      mutate(copy, record(copy.wire));
      expect(() => restoreEncoded(JSON.stringify(copy))).toThrow();
    };
    reject(copy => { copy.graph = "b1-replay-graph/v0"; });
    reject(copy => { copy.strings.push(copy.strings[0]!); });
    reject((copy, entries) => { entries[0]![0] = { s: copy.strings.length }; });
    reject((_copy, entries) => { entries.push(entries[0]!); });
    reject((_copy, entries) => { Reflect.set(entries[0]!, 0, 42); });
    reject((_copy, entries) => { entries.splice(entries.indexOf(entry(entries, "taxFromModel")), 1); });
    reject((_copy, entries) => {
      entry(record(entry(entries, "taxFromModel")[1]), "inputFingerprint")[1] = "fnv1a64:v1:0000000000000000";
    });
    reject((_copy, entries) => { entry(record(entry(entries, "terminalExecution")[1]), "runtime")[1] = null; });
  }
  const changed = { ...fixture.message.model, objects: { ...fixture.message.model.objects, Liability: [
    { ...(fixture.message.model.objects.Liability![0] as object), current_balance: "239" },
  ] as never } };
  expect(() => restoreHouseholdForecastEvidence(wire, changed)).toThrow();
  const window = restored.periods.at(-1)!.period;
  const replay = replayHouseholdForecastWindow(restored, window);
  expect(Object.keys(replay.state.d2PostedTransactions ?? {})).toHaveLength(months);
  expect(Object.values(replay.state.obligations)).toHaveLength(months);
  expect(Object.values(replay.state.obligations).every(claim => claim.outstandingAmount.isZero())).toBe(true);
  expect(replay.periods[0]!.transactions.map(tx => tx.legs.map(leg => [leg.type, leg.posting, leg.amount.amount.toString()]))).toEqual([
    [["liability", "debit", "10"], ["cash", "credit", "10"]],
  ]);
  expect(canonicalSerialize(replayHouseholdForecastWindow(restored, window).periods)).toBe(canonicalSerialize(replay.periods));
  fixture.withdraw();
  expect(() => restoreHouseholdForecastEvidence(wire, fixture.message.model)).toThrow();
  expect(() => replayHouseholdForecastWindow(restored, window)).toThrow();
});
