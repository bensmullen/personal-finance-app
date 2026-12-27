import { expect, it } from "vitest";
import { compileCashFlow, compileExecutableScenario } from "../../../../src/application/compiler/index.js";
import { registerHouseholdSourceSetPublisher } from "../../../../src/application/householdSourceSelection.js";
import { calculationFingerprint, type ForecastWorkerRequest } from "../../../../src/application/interactiveForecast.js";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";
import { inspectPersistedPersonalModel, savePersonalModel, type PersonalModelPersistencePort } from "../../../../src/application/personalPersistence.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { scenarioId } from "../../../../src/simulation/run.js";
import { resolveScenario, type ExecutableScenario } from "../../../../src/simulation/scenario.js";
import { instant } from "../../../../src/time/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { ordinaryHouseholdModel, publishOrdinaryWithdrawal } from "../retirementCash/fundedScenario.js";
import { fixture } from "../retirementCash/scenario.js";

it("compares separately published same-run originals after Save/Load and rejects unpublished changes", async () => {
  const { model: baselineModel, request: published } = ordinaryHouseholdModel(2);
  const expense = createSyntheticPersonalDraft().objects.Expense![0] as Record<string, unknown>;
  const model = { ...baselineModel, objects: { ...baselineModel.objects,
    Expense: [{ ...expense, amount: "10.01", start_date: "2026-07-01", end_date: null }] as never } };
  const { retirementCashSource, ...compiler } = published.compiler;
  const baseline = retirementCashSource!;
  const originalSourceSet = { publisherId: "test-comparison-custodian", runId: published.runIdentity };
  const rootId = scenarioId(baseline.scenarioId);
  const alternativeId = scenarioId("a1490000-0000-4000-8000-000000000002");
  const instantHorizon = { start: instant("2026-06-01T00:00:00.000Z"), end: instant("2026-08-01T00:00:00.000Z") };
  const root: ExecutableScenario = { scenarioId: rootId, name: rootId, horizon: instantHorizon, timestep: "monthly",
    enabled: true, stochastic: false, simulationCount: 1, changes: [] };
  const intent = { scenarioId: alternativeId, name: "Published alternative", changes: [
    { kind: "expense_inflation" as const, expenseId: String(expense.expense_id), annualRate: "0.12" },
  ] };
  const base = compileCashFlow(model, { ...compiler.cashFlow!, asOf: compiler.cashFlow!.simulationStart });
  if (base.status !== "compiled") throw new Error(JSON.stringify(base.diagnostics));
  const compiled = compileExecutableScenario(model, { scope: "cash_flow", compiled: base.value }, instantHorizon,
    { ...intent, baseScenarioId: rootId });
  if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
  const alternativeFingerprint = modeledPayrollKey(resolveScenario([root, compiled.value], alternativeId));
  const run = fixture(2);
  const alternative = publishOrdinaryWithdrawal({ ...run, context: { ...run.context, scenarioId: alternativeId } },
    "same-run-published-alternative", { identities: { household: baseline.householdId, person: baseline.personId,
      ira: baseline.sourceAccountId, bank: baseline.destinationAccountId } }).selection;
  let alternatePublished = true;
  let withdrawOnRead = false;
  let alternativeReads = 0;
  registerHouseholdSourceSetPublisher({ publisherId: originalSourceSet.publisherId, select: query => {
    if (query.modelFingerprint !== modeledPayrollKey(model) || query.householdId !== baseline.householdId ||
        query.context.runId !== originalSourceSet.runId || query.context.asOf !== "2026-06-28T00:00:00.000Z" ||
        query.context.dataCutoff !== "2026-06-28T00:00:00.000Z") return undefined;
    if (query.context.scenarioId === rootId)
      return { status: "selected", sources: { retirementCashSource: baseline } };
    if (alternatePublished && query.context.scenarioId === alternativeId && query.scenarioFingerprint === alternativeFingerprint &&
        (!withdrawOnRead || ++alternativeReads < 2))
      return { status: "selected", scenarioFingerprint: alternativeFingerprint, sources: { retirementCashSource: alternative } };
    return undefined;
  } });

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
    baseline: { netWorth: { amount: "1180.19" } },
    alternative: { netWorth: { amount: "1180.19" } },
    deltas: { cash: { amount: "0" }, netWorth: { amount: "0" } },
  });
  expect(response.result.alternatives[0]?.points[1]).toMatchObject({ deltas: { netWorth: { amount: "0" } } });

  const unpublished = { ...intent, changes: [{ ...intent.changes[0]!, annualRate: "0.13" }] };
  expect(runWorker({ ...message, intents: [unpublished] })).toMatchObject({ outcome: "result",
    result: { status: "unavailable", alternatives: [],
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: "HOUSEHOLD_SOURCE_SCENARIO_UNPUBLISHED" })]) } });
  expect(runWorker({ ...message, request: { ...request, dataCutoff: "2026-06-27" } })).toMatchObject({
    outcome: "result", result: { status: "unavailable", alternatives: [], diagnostics: [{ code: "HOUSEHOLD_SOURCE_SET_INCOMPLETE" }] },
  });
  withdrawOnRead = true;
  expect(runWorker()).toMatchObject({ outcome: "result", result: { status: "unavailable", alternatives: [] } });
  withdrawOnRead = false;
  alternatePublished = false;
  expect(runWorker()).toMatchObject({ outcome: "result", result: { status: "unavailable", alternatives: [] } });
}, 60_000);
