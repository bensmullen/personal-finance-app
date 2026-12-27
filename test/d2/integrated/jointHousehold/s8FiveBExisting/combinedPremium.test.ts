import { expect, it } from "vitest";
import { assertBalanced } from "../../../../../src/accounting/index.js";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { boundedEvidencePoints } from "../../../../../src/application/mortgageChartData.js";
import { replayHouseholdForecastWindow, runCompiledHouseholdProjection, runHouseholdForecastSummary } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { authoritativeFsaRestrictedPlan } from "../../../../../src/state/index.js";
import { money } from "../../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import { healthCase } from "./health.js";
import { at, family } from "./household.js";
import { fresh } from "./worker.js";

const fixture = healthCase("elected", 2, "combined-premium", "benefits_debt_treasury_premium");
const premium = fixture.premium!;

it("posts one independently sourced private premium beside pension, SSA, Treasury, debt and FSA", () => {
  const selected = fixture.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const { executable, kernel } = selected.value;
  const input = { compiled: executable, runContext: fixture.runContext };
  const actual = runCompiledHouseholdProjection(input);
  const independent = reference(input);
  const summary = runHouseholdForecastSummary({ kernel, overlay: executable, runContext: fixture.runContext });
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(at("2026-03-01"));
  expect(actual.periods.map(row => row.cash)).toEqual([money("2415.35"), money("3064.39")]);
  expect(actual.state.accounts[family.checking]?.cash).toEqual(money("1826.03"));
  expect(actual.state.obligations[premium.claimId]).toMatchObject({
    economicOwnerId: family.worker, originalAmount: money("37.83"), outstandingAmount: money("0"), settlementIds: [premium.eventId],
  });
  expect(actual.state.liabilities[premium.payable]?.balance).toEqual(money("0"));
  expect(authoritativeFsaRestrictedPlan(actual.state, fixture.health.scope)?.balance.currentRemaining).toEqual(money("228.38"));
  const journals = actual.periods.flatMap(row => row.transactions);
  const premiumJournals = journals.filter(row => row.date === at("2026-01-22"));
  expect(premiumJournals).toMatchObject([
    { type: "expense_recognition", legs: [{ type: "expense", amount: money("37.83") },
      { type: "liability", entityId: premium.payable, amount: money("37.83") }] },
    { type: "expense_settlement", legs: [{ type: "liability", entityId: premium.payable, amount: money("37.83") },
      { type: "cash", accountId: family.checking, posting: "credit", amount: money("37.83") }] },
  ]);
  for (const journal of premiumJournals) assertBalanced(journal);
  expect(journals.filter(row => row.type === "insurance_premium")).toEqual([]);
  expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(independent.periods.map(row => row.transactions)))
    .toBe(canonicalSerialize(actual.periods.map(row => row.transactions)));
}, 30_000);

it("releases the selected January premium from a cold worker and rejects an observed issuer withdrawal", () => {
  const response = executeForecastWorkerRequest(fixture.message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
  const forecast = response.result;
  expect(forecast.points.map(point => point.cash.amount)).toEqual(["2415.35", "3064.39"]);
  const selection = { operation: "monthly_evidence" as const, startIndex: 0, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(forecast, selection);
  const wire = JSON.parse(JSON.stringify(basis));
  const cold = restoreHouseholdForecastEvidence(wire, fixture.model);
  expect(restoreHouseholdForecastEvidence(wire, fixture.model)).toBe(cold);
  expect(replayHouseholdForecastWindow(cold, fixture.periods[0]!).periods[0]?.cash).toEqual(money("2415.35"));
  const fingerprint = points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
  const coordinates = { ...selection, requestId: 2, fingerprint };
  const request = { ...coordinates, points, source: { model: fixture.model, basis,
    ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) } };
  // This cohort starts a new process and qualifies the combined source books.
  const workerTimeout = 20_000;
  const admitted = fresh({ mode: "available", cohort: "combined_premium", request }, workerTimeout);
  const progress = { ...coordinates, phase: "projected", ownership: "transported_source", sourceIdentityMatched: true };
  expect(admitted.projected).toMatchObject(progress);
  expect(admitted.response).toMatchObject({ ...coordinates, outcome: "result", sourceIdentityMatched: true,
    measurements: { restore: { cache: "cold" } },
    detail: { cashChange: "1952.1", health: { aftertaxPremium: "37.83", medicalPaid: "83.28", medicalReimbursed: "0" } } });
  const revoked = fresh({ mode: "withdraw_premium_after_projection", cohort: "combined_premium", request }, workerTimeout);
  expect(revoked.projected).toMatchObject(progress);
  expect(revoked.response).toMatchObject({ ...coordinates, outcome: "error", sourceIdentityMatched: false });
  expect(revoked.response).not.toHaveProperty("detail");
}, 50_000);
