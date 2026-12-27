import { installComparisonSession } from "./comparisonSession.js";
import { expect, it } from "vitest";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { registerHouseholdSourceSetPublisher } from "../../../../src/application/householdSourceSelection.js";
import { calculationFingerprint, type ForecastWorkerRequest } from "../../../../src/application/interactiveForecast.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { inspectPersistedPersonalModel, savePersonalModel, type PersonalModelPersistencePort } from "../../../../src/application/personalPersistence.js";
import { domainId } from "../../../../src/identity/index.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { taxBalanceIds } from "../../../../src/simulation/tax/contracts.js";
import { money } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { ordinaryHouseholdModel } from "../retirementCash/fundedScenario.js";

it("compares separately published same-run originals after Save/Load and rejects unpublished changes", async () => {
  const { model, published, compiler, baseline, intent, originalSourceSet, control } = installComparisonSession();

  let stored: Awaited<ReturnType<PersonalModelPersistencePort["read"]>>;
  const port: PersonalModelPersistencePort = { read: async () => stored,
    replace: async next => { stored = structuredClone(next); }, remove: async () => { stored = undefined; } };
  expect(await savePersonalModel(port, model, { sourceSet: originalSourceSet })).toMatchObject({ status: "saved" });
  const saved = await inspectPersistedPersonalModel(port);
  if (saved.status !== "ready" || !saved.sourceSet) throw new Error("Missing saved publication");
  const request = { ...published, compiler: { ...compiler, originalSourceSet: saved.sourceSet } };
  const message: ForecastWorkerRequest = { operation: "scenario_comparison", requestId: 1, model: saved.model,
    request, intents: [intent], fingerprint: calculationFingerprint("scenario_comparison", saved.model, request, [intent]),
    performanceContext: { runId: request.runIdentity, dataClassification: "synthetic", modelCounts: {},
      executionLocation: "browser_worker", cacheState: "miss" } };
  const runWorker = (input: typeof message = message) => executeForecastWorkerRequest(structuredClone(input), { now: () => 0 });
  const response = runWorker();
  expect(response.outcome, JSON.stringify(response).slice(0, 2500)).toBe("result");
  if (response.outcome !== "result" || !("alternatives" in response.result))
    throw new Error("Missing comparison response");
  expect(response.result.status, JSON.stringify(response.result.diagnostics)).not.toBe("unavailable");
  expect(response.result.alternatives[0]?.points[0]).toMatchObject({
    baseline: { netWorth: { amount: "1200" } },
    alternative: { netWorth: { amount: "1200" } },
    deltas: { cash: { amount: "0" }, netWorth: { amount: "0" } },
  });
  expect(response.result.alternatives[0]?.points[1]).toMatchObject({ deltas: { netWorth: { amount: "0" } } });
  const comparison = response.result.alternatives[0]!;
  for (const side of ["baseline", "alternative"] as const) {
    const proof = householdEvidenceProof(comparison.points.map(point => point[side]));
    const restored = restoreHouseholdForecastEvidence(structuredClone(proof), saved.model);
    const june = replayHouseholdForecastWindow(restored, restored.periods[0]!.period);
    const state = june.state;
    expect(state.accounts[baseline.destinationAccountId]?.cash).toEqual(money("677.82"));
    expect(state.accounts[baseline.sourceAccountId]?.cash).toEqual(money("502.37"));
    expect(state.positions[taxBalanceIds("US:FEDERAL", "2026").creditPositionId]?.carryingValue).toEqual(money("19.81"));
    expect(Object.values(state.retirementDistributionAllocations ?? {})).toMatchObject([
      { gross: money("497.63"), netBank: money("477.82"), rmdSatisfaction: "not_applied" },
    ]);
    const independent = reference({ compiled: restored.replay.kernel.executable, runContext: restored.replay.runContext });
    expect(canonicalSerialize(june.periods[0]!.transactions)).toBe(canonicalSerialize(independent.periods[0]!.transactions));
  }

  const unpublished = { ...intent, changes: [{ ...intent.changes[0]!, annualRate: "0.13" }] };
  expect(runWorker({ ...message, intents: [unpublished] })).toMatchObject({ outcome: "result",
    result: { status: "unavailable", alternatives: [],
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: "HOUSEHOLD_SOURCE_SCENARIO_UNPUBLISHED" })]) } });
  expect(runWorker({ ...message, request: { ...request, dataCutoff: "2026-06-27" } })).toMatchObject({
    outcome: "result", result: { status: "unavailable", alternatives: [], diagnostics: [{ code: "HOUSEHOLD_SOURCE_SET_INCOMPLETE" }] },
  });
  expect(runWorker({ ...message, model: { ...message.model, modelId: domainId("model", "a1490000-0000-4000-8000-000000000003") } })).toMatchObject({
    outcome: "result", result: { status: "unavailable", alternatives: [], diagnostics: [{ code: "HOUSEHOLD_SOURCE_SET_INCOMPLETE" }] },
  });
  control.withdrawOnRead = true;
  expect(runWorker()).toMatchObject({ outcome: "result", result: { status: "unavailable", alternatives: [] } });
  control.withdrawOnRead = false;
  control.alternatePublished = false;
  expect(runWorker()).toMatchObject({ outcome: "result", result: { status: "unavailable", alternatives: [] } });
}, 60_000);

it.each([
  ["bank_signer", "An independently authorized BANK signer is missing"],
  ["law", "requires published tax or premium rules"],
] as const)("releases no baseline points when the source set lacks %s", (missing, explanation) => {
  const { model, request } = ordinaryHouseholdModel(1);
  const publisherId = `test-missing-${missing}`;
  registerHouseholdSourceSetPublisher({ publisherId, select: () => ({ status: "incomplete", missing }) });
  const { retirementCashSource: _source, ...compiler } = request.compiler;
  const workerRequest = { ...request, compiler: { ...compiler, originalSourceSet: { publisherId, runId: request.runIdentity } } };
  const response = executeForecastWorkerRequest({
    requestId: 1, operation: "baseline_forecast", model, request: workerRequest,
    fingerprint: calculationFingerprint("baseline_forecast", model, workerRequest),
    performanceContext: { runId: request.runIdentity, dataClassification: "synthetic", modelCounts: {},
      executionLocation: "browser_worker", cacheState: "miss" },
  }, { now: () => 0 });
  expect(response).toMatchObject({ outcome: "result", result: { status: "unavailable", message: expect.stringContaining(explanation),
    diagnostics: [{ code: "HOUSEHOLD_SOURCE_SET_INCOMPLETE" }] } });
  expect(response).not.toHaveProperty("result.points");
});

it.each([
  ["legacy_heloc", "no supported normal household servicing and replay path"],
  ["legacy_ira", "no independently qualified normal household posting path"],
  ["529_plan_transfer", "no independently qualified normal household posting path"],
] as const)("keeps %s outside ordinary source-backed posting and evidence", (route, explanation) => {
  const { model, request } = ordinaryHouseholdModel(1);
  const publisherId = `test-unsupported-${route}`;
  registerHouseholdSourceSetPublisher({ publisherId, select: () => ({ status: "unsupported", route }) });
  const { retirementCashSource: _source, ...compiler } = request.compiler;
  const selected = { ...request, compiler: { ...compiler, originalSourceSet: { publisherId, runId: request.runIdentity } } };
  const response = executeForecastWorkerRequest({
    requestId: 1, operation: "baseline_forecast", model, request: selected,
    fingerprint: calculationFingerprint("baseline_forecast", model, selected),
    performanceContext: { runId: selected.runIdentity, dataClassification: "synthetic", modelCounts: {},
      executionLocation: "browser_worker", cacheState: "miss" },
  }, { now: () => 0 });
  expect(response).toMatchObject({ outcome: "result", result: { status: "unavailable",
    message: expect.stringContaining(explanation), diagnostics: [{ code: "HOUSEHOLD_SOURCE_ROUTE_UNSUPPORTED" }] } });
  expect(response).not.toHaveProperty("result.points");
});
