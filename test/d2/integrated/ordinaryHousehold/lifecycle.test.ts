import { expect, it } from "vitest";
import { createHouseholdForecastRequest, restoreHouseholdForecastEvidence,
  runPersonalHouseholdForecast, type HouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { registerHouseholdSourceSetPublisher, type HouseholdOriginalSourceSet } from "../../../../src/application/householdSourceSelection.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import type { PortableModelEnvelope } from "../../../../src/model/modelVersion.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { ordinaryHouseholdModel } from "../retirementCash/fundedScenario.js";
import { backdoorModel } from "../retirementLifecycle/conversionFixture.js";
import { bank, cashBooks, educationCashAfterRothModel, roth, rothBooks, source } from "../retirementLifecycle/educationFixture.js";
import { accountId, books, workplaceModel } from "../retirementLifecycle/workplaceFixture.js";

function runSelected(publisherId: string, model: PortableModelEnvelope, published: HouseholdForecastRequest,
  sources: HouseholdOriginalSourceSet) {
  const { cashFlow, investments, liabilities } = published.compiler;
  const originalSourceSet = { publisherId, runId: published.runIdentity };
  registerHouseholdSourceSetPublisher({ publisherId, select: ({ context }) => context.runId === originalSourceSet.runId
    ? { status: "selected", sources } : undefined });
  const request = createHouseholdForecastRequest({ originalSourceSet, baseCurrency: cashFlow!.baseCurrency,
    asOf: published.asOf, dataCutoff: published.dataCutoff, simulationStart: cashFlow!.simulationStart,
    simulationEnd: cashFlow!.simulationEnd, selectedRootScenarioId: cashFlow!.scenarioId!,
    sameInstantCashFlowOrder: "income_before_expense", cashFlowExecutionAccountId: cashFlow!.executionAccountId!,
    investmentExecutionOwnerId: investments!.executionOwnerId, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: liabilities!.executionOwnerId, liabilityExecutionProfiles: [], retirementBindings: [],
  }, "a4830000-0000-4000-8000-000000000001");
  expect(request.runIdentity).toBe(published.runIdentity);
  const forecast = runPersonalHouseholdForecast(model, request);
  if (forecast.status === "unavailable") throw new Error(JSON.stringify(forecast));
  expect(forecast.requiresRetirementCashSourceObservation).toBe(true);
  const proof = householdEvidenceProof(forecast.points);
  expect(proof).toBeDefined();
  const restored = restoreHouseholdForecastEvidence(structuredClone(proof), model);
  const period = { start: instant(forecast.points[0]!.periodStart), end: instant(forecast.points[0]!.periodEnd) };
  const actual = replayHouseholdForecastWindow(restored, period);
  const independent = reference({ compiled: restored.replay.kernel.executable, runContext: restored.replay.runContext });
  expect(canonicalSerialize(actual.state)).toBe(canonicalSerialize(independent.state));
  expect(canonicalSerialize(actual.periods[0]!.transactions)).toBe(canonicalSerialize(independent.periods[0]!.transactions));
  return { actual, forecast };
}

it("admits the established workplace deposit and preserves its restricted account", () => {
  const { f, source, model, request } = workplaceModel(1);
  books.set(f.context.runId, source.providers);
  try {
    const { actual, forecast } = runSelected("test-workplace", model, request,
      { workplaceCashSource: request.compiler.workplaceCashSource! });
    expect(forecast.points[0]!.netWorth.amount).toBe("171.1");
    expect(actual.state.accounts[accountId]?.cash.toJSON()).toEqual(money("151.28").toJSON());
  } finally { books.delete(f.context.runId); }
});

it("replays the nondeductible IRA and conversion without recognizing the conversion as cash income", () => {
  const { model, request } = backdoorModel();
  const { forecast, actual } = runSelected("test-ira", model, request, {
    iraConversionSource: request.compiler.iraConversionSource!, iraContributionSource: request.compiler.iraContributionSource!,
  });
  expect(forecast.points[0]).toMatchObject({ netWorth: { amount: "950.34" }, statementIncome: { amount: "0" } });
  expect(Object.values(actual.state.contributions ?? {}).filter(row => row.character === "traditional_ira").map(row => row.amount.toJSON()))
    .toContainEqual(money("23.18").toJSON());
});

it("releases the existing funded IRA original as one occurrence with no recurring authority", () => {
  const { model, request } = ordinaryHouseholdModel();
  const selection = request.compiler.retirementCashSource!;
  const { actual } = runSelected("test-funded-distribution", model, request, { retirementCashSource: selection });
  expect(actual.state.accounts[selection.sourceAccountId]?.cash.toJSON()).toEqual(money("502.37").toJSON());
  expect(actual.state.accounts[selection.destinationAccountId]?.cash.toJSON()).toEqual(money("677.82").toJSON());
  expect(Object.values(actual.state.retirementDistributionAllocations ?? {})).toMatchObject([{ rmdSatisfaction: "not_applied" }]);
});

it("replays 529 withdrawal and trustee transfer against one plan balance and basis", () => {
  const { model, request, transfer, cash } = educationCashAfterRothModel();
  const { context } = transfer.f;
  rothBooks.set(context.runId, transfer.document.ports);
  cashBooks.set(context.runId, cash.document.ports);
  try {
    const { actual, forecast } = runSelected("test-529", model, request,
      { educationCashSource: cash.selection, educationRothSource: transfer.selection });
    expect(forecast.points[0]!.netWorth.amount).toBe("1150.08");
    expect(actual.state.accounts[source]?.cash.toJSON()).toEqual(money("448.96").toJSON());
    expect(actual.state.accounts[bank]?.cash.toJSON()).toEqual(money("151.04").toJSON());
    expect(actual.state.accounts[roth]?.cash.toJSON()).toEqual(money("450.03").toJSON());
  } finally {
    cashBooks.delete(context.runId);
    rothBooks.delete(context.runId);
  }
});
