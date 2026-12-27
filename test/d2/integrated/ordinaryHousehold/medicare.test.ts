import { beforeAll, expect, it } from "vitest";
import { serialize } from "node:v8";
import { assertBalanced } from "../../../../src/accounting/index.js";
import { compileHouseholdKernelForRun, restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { baselineResultMatchesRequest } from "../../../../src/application/interactiveForecast.js";
import { boundedEvidencePoints } from "../../../../src/application/mortgageChartData.js";
import { inspectPersistedPersonalModel, savePersonalModel, type PersonalModelPersistencePort } from "../../../../src/application/personalPersistence.js";
import { registerHouseholdSourceSetPublisher } from "../../../../src/application/householdSourceSelection.js";
import { replayHouseholdForecastWindow, replayHouseholdWindowEvidence, runCompiledHouseholdProjection } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize, createRunContext, scenarioId } from "../../../../src/simulation/run.js";
import { outstandingExpenseClaimsAmount } from "../../../../src/state/index.js";
import { money, USD } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import type { EvidenceWorkerRequest, ForecastWorkerResponse } from "../../../../ui/forecast/protocol.js";
import { family } from "../jointHousehold/s8FiveBExisting/household.js";
import { bank, uuid } from "../medicareBank/scenario.js";
import { baseline, installMedicareSession, model, sourceSet } from "./medicareSession.js";
import { inFreshWorker } from "./worker.js";

let fixture: ReturnType<typeof installMedicareSession>;
beforeAll(() => { fixture = installMedicareSession(); }, 30_000);
const clock = { now: () => 0 };

function readForecast(response: ForecastWorkerResponse) {
  if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result))
    throw new Error(JSON.stringify(response));
  return response.result;
}

async function savedModel() {
  let stored: Awaited<ReturnType<PersonalModelPersistencePort["read"]>>;
  const port: PersonalModelPersistencePort = { read: async () => stored,
    replace: async next => { stored = structuredClone(next); }, remove: async () => { stored = undefined; } };
  expect(await savePersonalModel(port, model(), { sourceSet: sourceSet() })).toMatchObject({ status: "saved" });
  const saved = await inspectPersistedPersonalModel(port);
  if (saved.status !== "ready" || !saved.sourceSet) throw new Error("Saved synthetic model or selection unavailable");
  expect(saved.sourceSet).toEqual(sourceSet());
  return { model: saved.model, sourceSet: saved.sourceSet };
}

it("uses saved household source selection for literal mixed BANK, SSA and zero/no-election economics", async () => {
  const { model: saved, sourceSet: savedSelection } = await savedModel();
  const message = baseline(saved, 12, savedSelection);
  expect(message.request.runIdentity).toBe(savedSelection.runId);
  expect(message.request.compiler.benefitSources).toBeUndefined();
  const { context, periods } = fixture.runs[1]!;
  const prepared = compileHouseholdKernelForRun(saved, message.request.compiler, context);
  if (prepared.status !== "compiled") throw new Error(JSON.stringify(prepared.diagnostics));
  const input = { compiled: prepared.value.executable, runContext: context };
  const exact = runCompiledHouseholdProjection(input);
  const frozen = reference(input);
  expect(exact.reachedThrough, canonicalSerialize(exact.diagnostics)).toBe(context.simulationEnd);
  expect(canonicalSerialize(exact.state)).toBe(canonicalSerialize(frozen.state));
  expect(canonicalSerialize(exact.periods.map(month => month.transactions))).toBe(canonicalSerialize(frozen.periods.map(month => month.transactions)));
  const january = exact.periods[0]!;
  for (const transaction of january.transactions) assertBalanced(transaction);
  expect(exact.state.accounts[bank()]?.cash.toJSON()).toEqual(money("55.87").toJSON());
  expect(exact.state.accounts[bank(1)]?.cash.toJSON()).toEqual(money("20.97").toJSON());
  expect(exact.state.accounts[family.checking]?.cash.toJSON()).toEqual(money("1343.91").toJSON());
  expect(january.cash.toJSON()).toEqual(money("1420.75").toJSON());
  const due = Object.values(exact.state.medicareRouteDueCoverage ?? {});
  expect(due.filter(row => row.kind === "bank_paid")).toHaveLength(2);
  expect(due.filter(row => row.kind === "inventory")).toHaveLength(24);
  expect(due.filter(row => row.kind === "zero")).toHaveLength(5);
  expect(due.filter(row => row.kind === "ssa")).toHaveLength(1);
  expect(exact.periods[1]?.transactions).toEqual([]);

  const forecast = readForecast(executeForecastWorkerRequest(structuredClone(message), clock));
  expect(baselineResultMatchesRequest(forecast, message.request)).toBe(true);
  expect(forecast.actualHistoryAvailable).toBe(false);
  expect(forecast.requiresBenefitSourceObservation).toBe(true);
  expect(forecast.status).toBe("incomplete");
  expect(forecast.points[0]).toMatchObject({ cash: { amount: "1420.75" },
    statementIncome: { amount: "1000.01" }, statementExpenses: { amount: "142.51" },
    benefitIncome: [{ gross: { amount: "1000.01" }, medicareDeduction: { amount: "77.29" },
      withheld: { amount: "0" }, deposited: { amount: "922.72" } }] });

  const selection = { operation: "monthly_evidence" as const, startIndex: 0, liabilityId: "" };
  const { points, basis } = boundedEvidencePoints(forecast, selection);
  const wire = structuredClone(basis);
  const cold = restoreHouseholdForecastEvidence(wire, saved);
  expect(restoreHouseholdForecastEvidence(wire, saved)).toBe(cold);
  const warm = restoreHouseholdForecastEvidence(basis, saved);
  expect(canonicalSerialize(cold.periods)).toBe(canonicalSerialize(warm.periods));
  const replay = replayHouseholdForecastWindow(cold, periods[0]!);
  expect(canonicalSerialize(replay.periods[0]!.transactions)).toBe(canonicalSerialize(january.transactions));
  const evidence: EvidenceWorkerRequest = { ...selection, requestId: 2, points,
    fingerprint: points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId, source: { basis, model: saved,
      ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) } };
  expect(executeForecastWorkerRequest(structuredClone(evidence), clock)).toMatchObject({
    outcome: "result", sourceIdentityMatched: true, detail: { cashChange: "857.5",
      premiumParts: expect.arrayContaining([
        expect.objectContaining({ kind: "ssa", part: "part_b", amount: "77.29", surcharge: "0" }),
        expect.objectContaining({ kind: "bank_paid", part: "part_d", amount: "44.13" }),
        expect.objectContaining({ kind: "bank_paid", part: "part_a", amount: "21.09" }),
      ]) },
  });
  const march = boundedEvidencePoints(forecast, { ...selection, startIndex: 2 });
  expect(executeForecastWorkerRequest({ ...evidence, requestId: 3, startIndex: 2, points: march.points,
    fingerprint: march.points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId,
    source: { ...evidence.source!, basis: march.basis } }, clock)).toMatchObject({
    outcome: "result", detail: { premiumParts: [{ kind: "zero", amount: "0", part: "part_a" }] },
  });
}, 60_000);

it("reobserves the terminal no-election inventory across the fresh worker's last outward messages", () => {
  const authored = model();
  const forecast = readForecast(executeForecastWorkerRequest(baseline(authored, 12), clock));
  const selection = { operation: "monthly_evidence" as const, startIndex: 11, liabilityId: "" };
  const { points, basis } = boundedEvidencePoints(forecast, selection);
  const fingerprint = points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
  const evidence = { ...selection, requestId: 3, points, fingerprint, source: { model: authored, basis,
    ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) } };
  const admitted = inFreshWorker("medicare", "available", evidence);
  expect(admitted.phases.at(-1)).toBe("projected");
  expect(admitted.response).toMatchObject({ outcome: "result", sourceIdentityMatched: true,
    measurements: { restore: { cache: "cold" } }, detail: { cashChange: "0" } });
  const missing = inFreshWorker("medicare", "unregistered", evidence);
  expect(missing.phases).toEqual([]);
  expect(missing.response).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
  const withdrawn = inFreshWorker("medicare", "withdraw", evidence);
  expect(withdrawn.phases.at(-1)).toBe("projected");
  expect(withdrawn.response).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
  expect(withdrawn.response).not.toHaveProperty("detail");
  const directoryWithdrawn = inFreshWorker("medicare", "withdraw-directory", evidence);
  expect(directoryWithdrawn.phases.at(-1)).toBe("projected");
  expect(directoryWithdrawn.response).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
  expect(directoryWithdrawn.response).not.toHaveProperty("detail");
}, 95_000);

it("bounds original reads and transport from the normal worker baseline over 1, 12 and 24 periods", () => {
  const rows = fixture.runs.map(({ count, months, context }) => {
    const message = baseline(model(), count);
    const before = { ...fixture.book.scopeMeter };
    const selector = { ...fixture.selectionMetrics };
    const immutableReads = () => fixture.book.immutableBytesRead() +
      months.reduce((n, month) => n + month.publishers.immutableBytesRead(), 0);
    const immutableBefore = immutableReads();
    months.forEach(month => month.reset());
    const response = executeForecastWorkerRequest(structuredClone(message), clock);
    const forecast = readForecast(response);
    expect(forecast.reachedThrough).toBe(context.simulationEnd);
    const after = fixture.book.scopeMeter;
    const readMeters = months.flatMap(month => Object.values({ ...month.publishers.meter, ...month.meter }));
    const selection = { operation: "monthly_evidence" as const, startIndex: count - 1, liabilityId: "" };
    const { points, basis } = boundedEvidencePoints(forecast, selection);
    const fingerprint = points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
    const evidence = { ...selection, requestId: 4, fingerprint, points, source: { model: message.model, basis,
      ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) } };
    const monthly = executeForecastWorkerRequest(structuredClone(evidence), clock);
    expect(monthly).toMatchObject({ outcome: "result", sourceIdentityMatched: true });
    const terminal = restoreHouseholdForecastEvidence(structuredClone(basis), message.model);
    const last = replayHouseholdWindowEvidence(terminal, terminal.periods.at(-1)!.period);
    const closing = last.result.state;
    // The last month of both longer runs has two inventories and no
    // elections. January has two inventories, two bank payments and one award.
    expect(last.healthKeys.medicare).toHaveLength(count === 1 ? 5 : 2);
    expect(last.healthKeys.fsa).toEqual([]);
    expect(last.healthKeys.medicare.every(key => closing.medicareRouteDueCoverage![key]!.eventAt >= terminal.periods.at(-1)!.period.start)).toBe(true);
    const coverage = Object.values(closing.medicareRouteDueCoverage ?? {});
    expect(coverage.filter(row => row.kind === "inventory")).toHaveLength(count * 2);
    expect(coverage.filter(row => row.kind === "bank_paid")).toHaveLength(2);
    expect(coverage.filter(row => row.kind === "ssa")).toHaveLength(1);
    return { count, originalReads: readMeters.reduce((n, row) => n + row.reads, 0),
      publisherBytes: readMeters.reduce((n, row) => n + row.bytes, 0) + after.bytes - before.bytes + after.compactBytes - before.compactBytes,
      immutableBytesRead: immutableReads() - immutableBefore,
      scopeReads: after.reads - before.reads + after.compactReads - before.compactReads,
      selectorReads: fixture.selectionMetrics.reads - selector.reads,
      selectorBytes: fixture.selectionMetrics.returnedBytes - selector.returnedBytes,
      baselineRequestBytes: serialize(message).byteLength, baselineResponseBytes: serialize(response).byteLength,
      monthlyRequestBytes: serialize(evidence).byteLength, monthlyResponseBytes: serialize(monthly).byteLength,
      retainedProofBytes: Buffer.byteLength(basis.encoded),
      terminalJournalBytes: Buffer.byteLength(canonicalSerialize(closing.d2PostedTransactions ?? {})),
      terminalClaimsBytes: Buffer.byteLength(canonicalSerialize({ coverage: closing.medicareRouteDueCoverage,
        obligations: closing.obligations })) };
  });
  console.info("Ordinary worker mixed Medicare growth", JSON.stringify(rows));
  const [, twelve, twentyFour] = rows;
  for (const key of ["originalReads", "publisherBytes", "immutableBytesRead", "scopeReads", "selectorReads", "selectorBytes",
    "baselineRequestBytes", "baselineResponseBytes", "monthlyRequestBytes", "monthlyResponseBytes", "retainedProofBytes",
    "terminalJournalBytes", "terminalClaimsBytes"] as const) {
    expect(twelve![key], key).toBeGreaterThan(0);
    expect(twentyFour![key], key).toBeLessThanOrEqual(twelve![key] * 2.5);
  }
}, 60_000);

it("fails closed for an unregistered source set or a withdrawn selected Medicare inventory", () => {
  const message = baseline(model(), 1);
  const missing = { ...message, request: { ...message.request, compiler: { ...message.request.compiler,
    originalSourceSet: { ...sourceSet(1), publisherId: "missing-test-publisher" } } } };
  expect(executeForecastWorkerRequest(missing, clock)).toMatchObject({ outcome: "result", result: { status: "unavailable",
    diagnostics: [expect.objectContaining({ code: "HOUSEHOLD_SOURCE_PUBLISHER_UNAVAILABLE" })] } });

  try {
    fixture.runs[0]!.months[0]!.publishers.controls.route = () => undefined;
    const result = executeForecastWorkerRequest(message, clock);
    expect(result).toMatchObject({ outcome: "result", result: { status: "unavailable" } });
    expect(result).not.toHaveProperty("result.points");
  } finally {
    delete fixture.runs[0]!.months[0]!.publishers.controls.route;
  }
});

it("keeps a full Medicare BANK payable when the named account is one cent short", () => {
  const authored = model("44.12");
  const message = baseline(authored, 1);
  const { context } = fixture.runs[0]!;
  const prepared = compileHouseholdKernelForRun(authored, message.request.compiler, context);
  if (prepared.status !== "compiled") throw new Error(JSON.stringify(prepared.diagnostics));
  expect(prepared.value.executable.reconciledOpeningState.accounts[bank()]?.cash.toJSON()).toEqual(money("44.12").toJSON());
  const input = { compiled: prepared.value.executable, runContext: context };
  const actual = runCompiledHouseholdProjection(input);
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(context.simulationEnd);
  expect(actual.state.accounts[bank()]!.cash.toJSON()).toEqual(money("44.12").toJSON());
  expect(outstandingExpenseClaimsAmount(actual.state, USD).toJSON()).toEqual(money("44.13").toJSON());
  expect(actual.periods[0]!.cash.toJSON()).toEqual(money("1409").toJSON());
  const partD = fixture.runs[0]!.months[0]!.input.bank.find(row => row.source.beneficiary === family.worker)!;
  const archive = actual.state.medicareRouteDueCoverage;
  expect(archive?.[partD.claimId], JSON.stringify(Object.entries(archive ?? {}).map(([key, row]) => [key, row.kind])))
    .toMatchObject({ kind: "bank_unfunded", expenseId: partD.expenseId });
  const physicalClaim = Object.values(actual.state.obligations).find(claim => claim.outstandingAmount.equals(money("44.13")));
  expect(physicalClaim).toMatchObject({ settlementIds: [] });
  const closing = canonicalSerialize(actual.state);
  expect(canonicalSerialize(reference(input).state)).toBe(closing);
  expect(canonicalSerialize(actual.state)).toBe(closing);
});

it.each(["bank_signer", "law", "legal_authority"] as const)("withholds financial results for a source set missing %s", missing => {
  const address = { ...sourceSet(1), publisherId: `test-missing:${missing}` };
  registerHouseholdSourceSetPublisher({ publisherId: address.publisherId, select: () => ({ status: "incomplete", missing }) });
  const response = executeForecastWorkerRequest(baseline(model(), 1, address), clock);
  expect(response).toMatchObject({ outcome: "result", result: { status: "unavailable",
    diagnostics: [expect.objectContaining({ code: "HOUSEHOLD_SOURCE_SET_INCOMPLETE" })] } });
  expect(response).not.toHaveProperty("result.points");
});

it("refuses a same-run alternative when the Medicare publisher only authorized the baseline scenario", () => {
  const { context, months } = fixture.runs[0]!;
  const differentScenario = createRunContext({ ...context, scenarioId: scenarioId(uuid(8920)) });
  const address = { publisherId: "test-medicare-baseline-only", runId: context.runId };
  registerHouseholdSourceSetPublisher({ publisherId: address.publisherId, select: () => ({
    status: "selected", sources: { medicareMonths: months.map(month => month.input) },
  }) });
  const authored = model();
  const result = compileHouseholdKernelForRun(authored, baseline(authored, 1, address).request.compiler, differentScenario);
  expect(result).toMatchObject({ status: "invalid_model",
    diagnostics: [expect.objectContaining({ code: "MEDICARE_ROUTE_RUN_SCOPE_NOT_ADMITTED" })] });
  expect(result).not.toHaveProperty("value");
});
