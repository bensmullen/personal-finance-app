import { expect, it } from "vitest";
import { assertBalanced } from "../../../../src/accounting/index.js";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { inspectPersistedPersonalModel, savePersonalModel, type PersonalModelPersistencePort } from "../../../../src/application/personalPersistence.js";
import { boundedEvidencePoints, householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { authoritativeFsaRestrictedPlan } from "../../../../src/state/index.js";
import { money } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { debtIds } from "../jointHousehold/s8FiveBExisting/debt.js";
import { family } from "../jointHousehold/s8FiveBExisting/household.js";
import { bank } from "../medicareBank/scenario.js";
import { bank as educationBank, holding, roth, source } from "../retirementLifecycle/educationFixture.js";
import { accountId as tsp } from "../retirementLifecycle/workplaceFixture.js";
import { distributionBank, distributionIra } from "./combinedLifecycle.js";
import { installMixedCombinedSession } from "./mixedCombinedSession.js";
import { inFreshWorker } from "./worker.js";

it("releases a single two-person A/B/C household through ordinary selection, independent replay and the last worker boundary", async () => {
  const { fixture, model: authored, message, health, lifecyclePublication } = installMixedCombinedSession(true);
  let stored: Awaited<ReturnType<PersonalModelPersistencePort["read"]>>;
  const port: PersonalModelPersistencePort = { read: async () => stored,
    replace: async next => { stored = structuredClone(next); }, remove: async () => { stored = undefined; } };
  const sourceSet = message.request.compiler.originalSourceSet!;
  expect(await savePersonalModel(port, authored, { sourceSet })).toMatchObject({ status: "saved" });
  const saved = await inspectPersistedPersonalModel(port);
  if (saved.status !== "ready") throw new Error("Combined household could not be reloaded");
  expect(saved.sourceSet).toEqual(sourceSet);
  const model = saved.model;
  const clock = { now: () => 0 };
  const result = executeForecastWorkerRequest(structuredClone({ ...message, model }), clock);
  if (result.outcome !== "result" || result.result.status === "unavailable" || !("points" in result.result))
    throw new Error(JSON.stringify(result).slice(0, 6000));
  const forecast = result.result;
  expect(forecast).toMatchObject({
    actualHistoryAvailable: false, status: "incomplete", reachedThrough: fixture.runContext.simulationEnd,
    requiresConsumerDebtObservation: true, requiresFixedIncomeSourceObservation: true,
    requiresBenefitSourceObservation: true, requiresHealthSourceObservation: true, requiresRetirementCashSourceObservation: true,
  });

  const archive = householdEvidenceProof(forecast.points)!;
  const cloned = structuredClone(archive);
  const cold = restoreHouseholdForecastEvidence(cloned, model);
  expect(restoreHouseholdForecastEvidence(cloned, model)).toBe(cold);
  const warm = restoreHouseholdForecastEvidence(archive, model);
  const frozen = reference({ compiled: cold.replay.kernel.executable, runContext: cold.replay.runContext });
  for (const [index, period] of fixture.periods.entries()) {
    const settled = replayHouseholdForecastWindow(cold, period);
    expect(canonicalSerialize(settled.periods)).toBe(canonicalSerialize(replayHouseholdForecastWindow(warm, period).periods));
    expect(canonicalSerialize(settled.periods[0]!.transactions)).toBe(canonicalSerialize(frozen.periods[index]!.transactions));
    settled.periods[0]!.transactions.forEach(assertBalanced);
  }
  const state = replayHouseholdForecastWindow(cold, fixture.periods[1]!).state;
  expect(canonicalSerialize(state)).toBe(canonicalSerialize(frozen.state));
  const { ira } = lifecyclePublication!;
  const literalAccountClosings = [
    [bank(), "39.93"], [family.checking, "1826.03"],
    [tsp, "151.28"], [ira.bank, "26.83"], [ira.selection.sourceAccountId, "397.01"],
    [ira.selection.destinationAccountId, "526.50"], [distributionIra, "502.37"], [distributionBank, "677.82"],
    [source, "448.96"], [educationBank, "151.04"], [roth, "450.03"],
  ] as const;
  for (const [id, amount] of literalAccountClosings) expect(state.accounts[id]?.cash, id).toEqual(money(amount));
  expect(state.positions[holding]?.carryingValue).toEqual(money("100.05"));
  expect(state.liabilities[debtIds.card]?.balance).toEqual(money("161.42"));
  expect(state.liabilities[debtIds.student]?.balance).toEqual(money("0"));
  expect(state.liabilities[debtIds.heloc]?.balance).toEqual(money("60.05"));
  expect(authoritativeFsaRestrictedPlan(state, health.scope)?.balance.currentRemaining).toEqual(money("228.38"));
  expect(Object.values(state.retirementDistributionAllocations ?? {})).toMatchObject([
    { gross: money("497.63"), netBank: money("477.82"), withholding: money("19.81"), allocations: [],
      withholdingCredits: [expect.objectContaining({ jurisdiction: "US:FEDERAL", amount: money("19.81") })],
      rmdSatisfaction: "not_applied", tax: "incomplete" },
  ]);
  expect(Object.values(state.contributions ?? {})).toEqual(expect.arrayContaining([
    expect.objectContaining({ personId: family.worker, accountId: ira.selection.sourceAccountId, amount: money("23.18"),
      buckets: expect.arrayContaining([expect.objectContaining({ identity: `person:${family.worker}:ira_shared:2026` })]) }),
    expect.objectContaining({ personId: family.retiree, accountId: roth, amount: money("350.01"),
      buckets: expect.arrayContaining([expect.objectContaining({ identity: `person:${family.retiree}:ira_shared:2026`, usedBefore: money("0") })]) }),
  ]));

  const evidence = (startIndex: number) => {
    const selection = { operation: "monthly_evidence" as const, startIndex, liabilityId: "" };
    const { points, basis } = boundedEvidencePoints(forecast, selection);
    return { ...selection, requestId: startIndex + 2, points,
      fingerprint: points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId,
      source: { model, basis, ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) } };
  };
  const first = inFreshWorker("mixed-lifecycle", "available", evidence(0));
  expect(first.phases.at(-1)).toBe("projected");
  expect(first.response).toMatchObject({ outcome: "result", sourceIdentityMatched: true,
    measurements: { restore: { cache: "cold" } }, detail: {
      iraContributions: [expect.objectContaining({ amount: "23.18", characterization: "nondeductible_basis_addition" })],
      iraConversions: [expect.objectContaining({ gross: "426.37", characterization: "annual_closeout_required" })],
      educationMovements: [
        { kind: "roth_trustee_transfer", gross: "350.01", basisRecovered: "280" },
        { kind: "nonqualified_distribution", gross: "101.03", basisRecovered: "80.83", federalTaxableEarnings: "20.2" },
      ],
    } });
  const last = inFreshWorker("mixed-lifecycle", "available", evidence(1));
  expect(last.phases.at(-1)).toBe("projected");
  expect(last.response).toMatchObject({ outcome: "result", sourceIdentityMatched: true });
  const withdrawn = inFreshWorker("mixed-lifecycle", "withdraw", evidence(1));
  expect(withdrawn.phases.at(-1)).toBe("projected");
  expect(withdrawn.response).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
  expect(withdrawn.response).not.toHaveProperty("detail");
}, 105_000);
