import { explain } from "../ui/authoring/forecastRecovery.js";
import { diagnosticTargets } from "../ui/authoring/diagnosticTargets.js";
import { expect, it } from "vitest";
import { changeRequest, planningRequests, withOpeningUnitPrice, type Request } from "../src/application/planningRequests.js";
import { compileDomainMechanics } from "../src/application/compiler/domainMechanics.js";
import { createPrimitiveRuntimeStateStore } from "../src/simulation/period.js";
import { executeDomainOperation } from "../src/simulation/domainMechanics.js";
import { checkedSchedules } from "../src/application/compiler/forecastSchedules.js";
import { addPersonalObject, createGoldenHouseholdDraft } from "../src/application/personalMvp.js";
import { exportPersonalModelJson, importPersonalModelJson } from "../src/application/modelPortability.js";
import { GOLDEN_HOUSEHOLD_IDS as family, createGoldenHouseholdSessionConfiguration } from "../src/application/goldenHousehold.js";
import { createHouseholdForecastRequest, restoreHouseholdForecastEvidence } from "../src/application/householdProjection.js";
import { boundedEvidencePoints, householdEvidenceProof } from "../src/application/mortgageChartData.js";
import { replayHouseholdForecastWindow } from "../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../src/simulation/run.js";
import { executeForecastWorkerRequest } from "../ui/forecast/execute.js";
import { calculationFingerprint } from "../src/application/interactiveForecast.js";
import { money } from "../src/values/index.js";

const account = "a4890000-0000-4000-8000-000000000001";
const model = addPersonalObject(createGoldenHouseholdDraft(), "Account", account, {
  name: "IRA cash", owner_id: family.person, account_type: "traditional_ira", currency: "USD",
  opening_date: "2026-01-01", opening_balance: "800.02", tax_treatment: "tax_deferred" });
const draw: Request = { goal: "draw", id: "a4890000-0000-4000-8000-000000000002", answers: {
  account, bank: family.checking, date: "2026-01-11", repeat: "monthly", end: "2026-03-11",
  amount: "400.01", withholding: "10.01" } };
const premium: Request = { goal: "premium", id: "a4890000-0000-4000-8000-000000000003", answers: {
  person: family.person, bank: family.checking, date: "2026-01-12", repeat: "once", amount: "39.99" } };

function run(draft: typeof model) {
  const request = createHouseholdForecastRequest({ ...createGoldenHouseholdSessionConfiguration(), simulationEnd: "2026-04-01" },
    "a4890000-0000-4000-8000-000000000004");
  const response = executeForecastWorkerRequest({ operation: "baseline_forecast", requestId: 1, model: draft, request,
    fingerprint: calculationFingerprint("baseline_forecast", draft, request),
    performanceContext: { runId: request.runIdentity, dataClassification: "synthetic", modelCounts: {},
      executionLocation: "browser_worker", cacheState: "miss" } }, { now: () => 0 });
  if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result))
    throw new Error(JSON.stringify(response));
  return response.result;
}

it("commits cash estimates once, preserves principal and releases a reconciled cold month", () => {
  const base = run(model);
  const saved = importPersonalModelJson(exportPersonalModelJson(changeRequest(changeRequest(model, draw), premium)));
  expect(planningRequests(saved)).toEqual([]);
  const forecast = run(saved);
  expect(forecast).toMatchObject({ actualHistoryAvailable: false, status: "incomplete" });
  expect(forecast.points).toHaveLength(3);
  expect(forecast.openingSnapshot.netWorth).toEqual(base.openingSnapshot.netWorth);
  const first = forecast.points[0]!;
  expect(first.retirementPayments).toBeUndefined();
  expect(first.statementIncome).toEqual(base.points[0]!.statementIncome);
  expect(money(first.statementExpenses.amount).minus(money(base.points[0]!.statementExpenses.amount))).toEqual(money("39.99"));
  const restored = restoreHouseholdForecastEvidence(structuredClone(householdEvidenceProof(forecast.points)), saved);
  const actual = replayHouseholdForecastWindow(restored, { start: restored.replay.runContext.simulationStart, end: restored.replay.runContext.simulationEnd });
  const frozen = reference({ compiled: restored.replay.kernel.executable, runContext: restored.replay.runContext });
  expect(canonicalSerialize(actual.state)).toBe(canonicalSerialize(frozen.state));
  expect(canonicalSerialize(actual.periods.map(row => row.transactions))).toBe(canonicalSerialize(frozen.periods.map(row => row.transactions)));
  expect(actual.state.accounts[account]?.cash).toEqual(money("0"));
  expect(Object.keys(actual.state.retirementDistributionAllocations ?? {})).toEqual([]);
  const selection = { operation: "monthly_evidence" as const, startIndex: 0, liabilityId: "" };
  const { points, basis } = boundedEvidencePoints(forecast, selection);
  const fingerprint = points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
  const evidence = { ...selection, requestId: 2, points, fingerprint, source: { model: saved, basis,
    ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) } };
  expect(executeForecastWorkerRequest(structuredClone(evidence), { now: () => 0 })).toMatchObject({
    outcome: "result", detail: { modeledPayments: [
      { from: account, amount: "400.01", withheld: "10.01", net: "390", to: family.checking },
      { from: family.checking, amount: "39.99" }],
      accountChanges: expect.arrayContaining([{ id: account, before: "800.02", after: "400.01" }]) } });
}, 30_000);

it("rejects invalid links, missing elections, hidden imported duplicates and a one-cent overdraw", () => {
  for (const patch of [{ withholding: "" }, { withholding: "400.01" }, { amount: "800.03" }, { bank: account },
    { amount: "10.001" }, { repeat: "weekly" }, { account: family.checking }])
    expect(() => changeRequest(model, { ...draw, answers: { ...draw.answers, ...patch } })).toThrow();
  const saved = changeRequest(model, { ...draw, answers: { ...draw.answers, withholding: "0" } });
  expect(checkedSchedules(saved)).toHaveLength(1);
  expect(() => checkedSchedules({ ...saved, objects: { ...saved.objects, ForecastSchedule: [
    ...saved.objects.ForecastSchedule!, ...saved.objects.ForecastSchedule!] } })).toThrow(/duplicate/);
  expect(checkedSchedules(changeRequest(saved, draw, true))).toEqual([]);
});

it("moves a cent with explicit zero withholding, retries once and rejects a later shortfall atomically", () => {
  const plan = changeRequest(model, { ...draw, answers: { ...draw.answers, amount: "0.01", withholding: "0" } });
  const result = compileDomainMechanics(plan, { baseCurrency: "USD", asOf: "2026-01-01",
    simulationStart: "2026-01-01", simulationEnd: "2026-04-01", executionOwnerId: family.person });
  if (result.status !== "compiled") throw new Error(JSON.stringify(result.diagnostics));
  const { openingState: state, input } = result.value;
  expect(Object.keys(state.accounts).sort()).toEqual([account, family.checking].sort());
  expect(input.holdings).toEqual([]);
  expect(input.operations).toHaveLength(2);
  const [first, second] = input.operations;
  const opened = { state, primitiveState: createPrimitiveRuntimeStateStore() };
  const after = executeDomainOperation(opened, input, first!);
  expect(state.accounts[account]!.cash).toEqual(money("800.02"));
  expect(after.state.accounts[account]!.cash).toEqual(money("800.01"));
  expect(after.state.accounts[family.checking]!.cash).toEqual(money("20000.01"));
  expect(after.facts.transactions?.[0]?.legs).toHaveLength(2);
  expect(after.facts.taxDiagnostics?.[0]).toBeDefined();
  const committed = canonicalSerialize(after.state);
  expect(canonicalSerialize(executeDomainOperation(after, input, first!).state)).toBe(committed);
  expect(() => executeDomainOperation(after, input, { ...second!, amount: "800.02" })).toThrow();
  expect(() => executeDomainOperation(after,input,{...second!,amount:"800.02"})).toThrow(expect.objectContaining({
    issues:[expect.objectContaining({code:"MODELED_WITHDRAWAL_UNFUNDED", entityId:draw.id,
      operationId:second!.id, fieldPath:"amount", at:second!.at,relatedIds:expect.arrayContaining([family.checking,account])})],
  }));
  expect(canonicalSerialize(after.state)).toBe(committed);
  expect(executeDomainOperation(after, input, second!).state.accounts[account]!.cash).toEqual(money("800"));
});

it("derives an exact opening value without overwriting an imported quote or basis", () => {
  const target = "a4890000-0000-4000-8000-000000000041";
  const draft = addPersonalObject(model, "Investment", target, { account_id: account,
    investment_type: "fund", symbol: "FUND", quantity: "1.25", after_tax_basis: "0" });
  const priced = withOpeningUnitPrice(draft, target, "100.04");
  expect(priced.objects.Investment!.at(-1)).toMatchObject({ price: "100.04", market_value: "125.05", after_tax_basis: "0" });
  expect(withOpeningUnitPrice(priced, target, "80").objects.Investment!.at(-1)).toMatchObject({ market_value: "100" });
  expect(() => withOpeningUnitPrice(priced, family.retirementInvestment, "80")).toThrow();
  expect(() => withOpeningUnitPrice(priced, target, "0")).toThrow();
  expect(() => withOpeningUnitPrice(priced, target, "80.001")).toThrow();
});

it("returns every rejected payment field to its own schedule and keeps the account scope", () => {
  const saved = changeRequest(model,draw);
  const damaged = {...saved,objects:{...saved.objects,ForecastSchedule:[{
    id:draw.id,version:1,goal:draw.goal,answers:{...draw.answers,amount:"800.03",bank:account,withholding:""},
  }]}};
  const result = compileDomainMechanics(damaged,{baseCurrency:"USD",asOf:"2026-01-01",simulationStart:"2026-01-01",
    simulationEnd:"2026-04-01",executionOwnerId:family.person});
  expect(result.status).toBe("unsupported");
  expect(result.diagnostics.map(d => d.fieldPath).sort()).toEqual(["amount","bank","withholding"]);
  for (const item of result.diagnostics) {
    expect(item.entityId).toBe(draw.id);
    expect(diagnosticTargets(damaged,item).map(t=>t.type)).toEqual(["ForecastSchedule","Account"]);
    expect(explain(item,damaged,true).action).toEqual({kind:"schedule",id:draw.id,goal:"draw",field:item.fieldPath});
  }
});
