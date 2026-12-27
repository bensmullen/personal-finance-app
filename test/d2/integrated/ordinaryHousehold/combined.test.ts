import { expect, it } from "vitest";
import { baselineResultMatchesRequest } from "../../../../src/application/interactiveForecast.js";
import { boundedEvidencePoints } from "../../../../src/application/mortgageChartData.js";
import { registerHouseholdSourceSetPublisher } from "../../../../src/application/householdSourceSelection.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { request } from "../jointHousehold/s8FiveBExisting/household.js";
import { scenario } from "../jointHousehold/s8FiveBExisting/scenario.js";
import { uuid } from "../medicareBank/scenario.js";
import { combinedBaseline, installCombinedSession } from "./combinedSession.js";
import { inFreshWorker } from "./worker.js";

it("selects the composed pension, SSA, debt, Treasury, premium and FSA originals through the normal request", () => {
  const fixture = installCombinedSession();
  const message = combinedBaseline(fixture);
  const response = executeForecastWorkerRequest(structuredClone(message), { now: () => 0 });
  if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result))
    throw new Error(JSON.stringify(response));
  const forecast = response.result;
  expect(baselineResultMatchesRequest(forecast, message.request)).toBe(true);
  expect(forecast).toMatchObject({ requiresBenefitSourceObservation: true, requiresConsumerDebtObservation: true,
    requiresHealthSourceObservation: true, requiresFixedIncomeSourceObservation: true, status: "incomplete",
    reachedThrough: "2026-03-01T00:00:00.000Z", actualHistoryAvailable: false });
  expect(forecast.points.map(point => point.cash.amount)).toEqual(["2415.35", "3064.39"]);
  const selection = { operation: "monthly_evidence" as const, startIndex: 0, liabilityId: "" };
  const { points, basis } = boundedEvidencePoints(forecast, selection);
  const fingerprint = points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
  const evidence = { ...selection, requestId: 2, points, fingerprint, source: { model: fixture.model, basis,
    ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) } };
  const admitted = inFreshWorker("combined", "available", evidence);
  expect(admitted.phases.at(-1)).toBe("projected");
  expect(admitted.response).toMatchObject({ outcome: "result", sourceIdentityMatched: true,
    measurements: { restore: { cache: "cold" } }, detail: { cashChange: "1952.1",
      bonds: expect.arrayContaining([
        expect.objectContaining({ family: "series_ee", cash: "243.4", basisChange: "-240.99" }),
        expect.objectContaining({ family: "tips", cash: "0", basisChange: "56" }),
      ]),
      health: { aftertaxPremium: "37.83", medicalPaid: "83.28" } } });
}, 45_000);

it("keeps the valid January prefix when a selected lender original changes by one cent in February", () => {
  const fixture = scenario("ordinary-one-cent", uuid(9184), { months: 2, debt: "one_cent_changed", ssa: false });
  const publisherId = "test-household-directory-revised-debt";
  const { runId } = fixture.runContext;
  registerHouseholdSourceSetPublisher({ publisherId, select: query => query.context.runId !== runId ? undefined : ({
    status: "selected", sources: {
      benefitSources: { pension: [fixture.pension.selection] }, fixedIncomeSources: fixture.treasury!.selections,
      consumerDebtSources: fixture.debt!.selection.consumerDebtSources, consumerLoanProfiles: fixture.debt!.selection.liabilityExecutionProfiles,
    },
  }) });
  const message = request(fixture.model, 2, uuid(9185), { originalSourceSet: { publisherId, runId } });
  const response = executeForecastWorkerRequest(message, { now: () => 0 });
  if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result))
    throw new Error(JSON.stringify(response));
  expect(response.result).toMatchObject({ status: "incomplete", reachedThrough: "2026-02-01T00:00:00.000Z",
    stoppedAt: "2026-02-01T00:00:00.000Z",
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: "FIXED_LOAN_ORIGINAL_CHANGED" })]),
    points: [expect.objectContaining({ cash: { amount: "1378.16", currency: "USD" } })] });
});
