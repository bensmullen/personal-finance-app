import { expect, it } from "vitest";
import { compileHouseholdTax } from "../../../../src/application/compiler/tax.js";
import { objects } from "../../../../src/application/compiler/shared.js";
import { createHouseholdForecastRequest, restoreHouseholdForecastEvidence,
  runPersonalHouseholdForecast, type HouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { registerHouseholdSourceSetPublisher, type HouseholdOriginalSourceSet } from "../../../../src/application/householdSourceSelection.js";
import { boundedEvidencePoints, householdEvidenceProof, restoreHouseholdEvidencePoints } from "../../../../src/application/mortgageChartData.js";
import { domainId } from "../../../../src/identity/index.js";
import type { PortableModelEnvelope } from "../../../../src/model/modelVersion.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { taxBalanceIds } from "../../../../src/simulation/tax/contracts.js";
import { instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { ordinaryHouseholdModel, publishOrdinaryWithdrawal, sources } from "../retirementCash/fundedScenario.js";
import { fixture, uuid } from "../retirementCash/scenario.js";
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
  return { actual, forecast, request };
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

it("admits a second member through the ordinary IRA cash source and withholds selected evidence after revocation", () => {
  const { model: single, request: published } = ordinaryHouseholdModel();
  const first = published.compiler.retirementCashSource!;
  const recipient = domainId("person", uuid(713));
  const f = fixture();
  const { selection, raw } = publishOrdinaryWithdrawal({ ...f, context: { ...f.context, scenarioId: first.scenarioId } },
    "second-member-ordinary", { identities: {
      household: first.householdId, person: recipient, ira: first.sourceAccountId, bank: first.destinationAccountId,
    } });
  const model: PortableModelEnvelope = { ...single, objects: { ...single.objects,
    Person: [...objects(single, "Person"), { ...objects(single, "Person")[0]!, person_id: recipient, name: "Second synthetic member" }],
    Household: [{ ...objects(single, "Household")[0]!, members: [first.personId, recipient] }],
    Account: objects(single, "Account").map(account => account.account_id === first.sourceAccountId
      ? { ...account, owner_id: recipient } : account),
  } };
  try {
    const { actual, forecast, request } = runSelected("test-second-member-ira", model, published, { retirementCashSource: selection });
    expect(forecast.points[0]?.retirementPayments).toMatchObject([{ personId: recipient,
      gross: { amount: "497.63" }, deposited: { amount: "477.82" }, withheld: { amount: "19.81" } }]);
    expect(actual.state.accounts[selection.sourceAccountId]).toMatchObject({ ownerId: recipient, cash: money("502.37") });
    expect(actual.state.accounts[selection.destinationAccountId]?.cash).toEqual(money("677.82"));
    expect(actual.state.positions[taxBalanceIds("US:FEDERAL", "2026").creditPositionId]?.carryingValue).toEqual(money("19.81"));
    expect(Object.values(actual.state.retirementDistributionAllocations ?? {})).toMatchObject([
      { gross: money("497.63"), netBank: money("477.82"), rmdSatisfaction: "not_applied", tax: "incomplete" },
    ]);
    const wrongOwner = { ...model, objects: { ...model.objects, Account: single.objects.Account! } };
    expect(runPersonalHouseholdForecast(wrongOwner, request)).toMatchObject({ status: "unavailable",
      diagnostics: [expect.objectContaining({ code: "RETIREMENT_CASH_OPENING_INVALID" })] });
    expect(runPersonalHouseholdForecast(model, { ...request, dataCutoff: "2026-06-14" })).toMatchObject({ status: "unavailable",
      diagnostics: [expect.objectContaining({ code: "RETIREMENT_SCOPE_MISMATCH" })] });
    expect(runPersonalHouseholdForecast(model, { ...request, runIdentity: uuid(714) })).toMatchObject({ status: "unavailable",
      diagnostics: [expect.objectContaining({ code: "HOUSEHOLD_SOURCE_RUN_MISMATCH" })] });
    const choice = { operation: "monthly_evidence" as const, startIndex: 0, liabilityId: "" };
    const { points, basis } = boundedEvidencePoints(forecast, choice);
    const message = { ...choice, requestId: 1, points,
      fingerprint: points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId, source: { model, basis } };
    expect(executeForecastWorkerRequest(structuredClone(message), { now: () => 0 }).outcome).toBe("result");
    const altered = { ...message, points: points.map(point => ({ ...point, retirementPayments:
      point.retirementPayments!.map(row => ({ ...row, deposited: { ...row.deposited, amount: "477.83" } })) })) };
    expect(executeForecastWorkerRequest(structuredClone(altered), { now: () => 0 }).outcome).toBe("error");
    const wire = structuredClone(basis);
    const phases: string[] = [];
    const select = (input = points) => restoreHouseholdEvidencePoints(wire, choice, input, message.fingerprint, undefined,
      { now: () => 0, record: () => {}, phase: value => phases.push(value) }, model);
    expect(select()).toHaveLength(1);
    expect(select()).toHaveLength(1);
    expect(() => select(altered.points)).toThrow(/distribution differs/);
    expect(phases.filter(phase => phase === "retirement_index_created")).toHaveLength(1);
    expect(phases.filter(phase => phase === "restore_warm")).toHaveLength(2);
    let revoked = false;
    const denied = executeForecastWorkerRequest(structuredClone(message), { now: () => 0 }, progress => {
      if (progress.outcome === "progress" && progress.phase === "projected") {
        revoked = true;
        sources.delete(raw.sourceId);
      }
    });
    expect(revoked).toBe(true);
    expect(() => select()).toThrow();
    expect(denied.outcome).toBe("error");
    expect(denied).not.toHaveProperty("detail");
    expect(runPersonalHouseholdForecast(model, request)).toMatchObject({ status: "unavailable",
      diagnostics: [expect.objectContaining({ code: "RETIREMENT_SOURCE_UNAVAILABLE" })] });
  } finally { sources.delete(raw.sourceId); }
}, 30_000);

it("requires annual close before final tax settlement while permitting an in-year estimated payment", () => {
  const { model } = ordinaryHouseholdModel();
  const at = instant("2026-12-31T23:59:59.998Z");
  const payments = [{ id: "estimated", jurisdiction: "US:FEDERAL", at, kind: "estimated" as const, amount: money("0.01") }];
  const final = { id: "close-2026", jurisdiction: "US:FEDERAL", taxYear: "2026", at };
  expect(compileHouseholdTax(model, { payments, settlements: [final] })).toMatchObject({ status: "invalid_model",
    diagnostics: [expect.objectContaining({ message: expect.stringContaining("cannot precede its annual close") })] });
  expect(compileHouseholdTax(model, { payments, settlements: [{ ...final, at: instant("2026-12-31T23:59:59.999Z") }] }))
    .toMatchObject({ status: "compiled", value: { payments } });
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
