import { expect, it } from "vitest";
import { compileHouseholdKernelForRun } from "../../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { registerHouseholdSourceSetPublisher } from "../../../../src/application/householdSourceSelection.js";
import { registerRetirementHistoryPublisher } from "../../../../src/simulation/d2/integration/retirementCash/history.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { ordinaryHouseholdModel } from "../retirementCash/fundedScenario.js";
import { fixture } from "../retirementCash/scenario.js";

it.each([
  ["missing", "RETIREMENT_HISTORY_PUBLISHER_UNAVAILABLE"],
  ["unfenced", "RETIREMENT_HISTORY_GUARD_UNSUPPORTED"],
  ["guarded", "RETIREMENT_FUNDED_RMD_ROUTE_UNSUPPORTED"],
  ["revised-at-fence", "RETIREMENT_HISTORY_SOURCE_CHANGED"],
  ["invalid-owner", "RETIREMENT_HISTORY_SCOPE_MISMATCH"],
] as const)("returns a typed %s recurring retirement gap through ordinary worker selection", (mode, code) => {
  const { model, request } = ordinaryHouseholdModel(2, false);
  const { retirementCashSource, ...compiler } = request.compiler;
  const { householdId, personId, sourceAccountId } = retirementCashSource!;
  const publisherId = `test-history-${mode}`;
  let opens = 0;
  if (mode !== "missing") registerRetirementHistoryPublisher({
    publisherId,
    open: scope => {
      opens++;
      return { scope, frontier: { epoch: 0, entryCount: 0, authorityRevision: 0 }, entries: [],
        completeness: "complete_since_commencement", commencement: scope.simulationStart, completeThrough: scope.dataCutoff };
    },
    changesSince: (scope, frontier) => ({ scope, frontier, previousEpoch: frontier.epoch, changes: [] }),
    // This static empty fixture cannot mutate. The independent mutable fence
    // witness is in retirementCash/history.test.ts.
    ...(mode === "guarded" || mode === "revised-at-fence" ? {
      withCurrentRevision: <T>(_scope: unknown, _frontier: unknown, observe: () => T) => mode === "revised-at-fence"
        ? { status: "incomplete" as const, reason: "source_changed" as const }
        : { status: "current" as const, value: observe() },
    } : {}),
  });
  const directory = `test-retirement-directory-${mode}`;
  registerHouseholdSourceSetPublisher({ publisherId: directory, select: () => ({ status: "selected", sources: {
    recurringRetirementHistory: { publisherId, householdId, personId: mode === "invalid-owner" ? householdId : personId,
      accountId: sourceAccountId },
  } }) });
  const selected = { ...request, compiler: { ...compiler, originalSourceSet: { publisherId: directory, runId: request.runIdentity } } };
  const response = executeForecastWorkerRequest(structuredClone({
    operation: "baseline_forecast" as const, requestId: 1, request: selected, model,
    fingerprint: calculationFingerprint("baseline_forecast", model, selected),
    performanceContext: { runId: request.runIdentity, dataClassification: "synthetic" as const, modelCounts: {},
      executionLocation: "browser_worker" as const, cacheState: "miss" as const },
  }), { now: () => 0 });
  expect(response).toMatchObject({ outcome: "result", result: { status: "unavailable",
    diagnostics: expect.arrayContaining([expect.objectContaining({ code })]) } });
  if (response.outcome !== "result") throw new Error(JSON.stringify(response));
  expect(response.result).not.toHaveProperty("points");
  expect(opens).toBe(mode === "missing" || mode === "invalid-owner" ? 0 : 1);
  const context = { ...fixture(2).context, scenarioId: retirementCashSource!.scenarioId };
  expect(compileHouseholdKernelForRun(model, selected.compiler, context)).toMatchObject({
    status: mode === "invalid-owner" ? "invalid_model" : "unsupported",
    diagnostics: [expect.objectContaining({ code })],
  });
});
