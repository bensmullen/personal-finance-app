import { installMixedCombinedSession } from "./mixedCombinedSession.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { family } from "../jointHousehold/s8FiveBExisting/household.js";
import { bank } from "../medicareBank/scenario.js";
import { expect, it } from "vitest";
import { compileHouseholdKernelForRun, restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { replayHouseholdWindowEvidence, runCompiledHouseholdProjection } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { authoritativeFsaRestrictedPlan } from "../../../../src/state/index.js";
import { money } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";

it("composes mixed Medicare beside pension, debt, Treasury, a private health premium and FSA in the same selected household", () => {
  const { fixture, model, message, health } = installMixedCombinedSession();
  const context = fixture.runContext;
  const { simulationEnd } = context;
  const run = compileHouseholdKernelForRun(model, message.request.compiler, context);
  if (run.status !== "compiled") throw new Error(JSON.stringify(run.diagnostics));
  const input = { compiled: run.value.executable, runContext: context };
  const actual = runCompiledHouseholdProjection(input);
  const independent = reference(input);
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(simulationEnd);
  expect(actual.periods.map(month => month.cash.amount.toString())).toEqual(["2455.28", "3104.32"]);
  expect(actual.state.accounts[bank()]?.cash.toJSON()).toEqual(money("39.93").toJSON());
  expect(actual.state.accounts[family.checking]?.cash.toJSON()).toEqual(money("1826.03").toJSON());
  expect(authoritativeFsaRestrictedPlan(actual.state, health.scope)?.balance.currentRemaining.toJSON())
    .toEqual(money("228.38").toJSON());
  expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(independent.periods.map(row => row.transactions))).toBe(canonicalSerialize(actual.periods.map(row => row.transactions)));
  const response = executeForecastWorkerRequest(structuredClone(message), { now: () => 0 });
  if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result))
    throw new Error(JSON.stringify(response));
  expect(response.result.points.map(point => point.cash.amount)).toEqual(["2455.28", "3104.32"]);
  const wire = structuredClone(householdEvidenceProof(response.result.points));
  const cold = restoreHouseholdForecastEvidence(wire, model);
  const { result: replay, healthKeys } = replayHouseholdWindowEvidence(cold, fixture.periods[1]!);
  expect(canonicalSerialize(replay.state)).toBe(canonicalSerialize(actual.state));
  expect(Object.keys(replay.state.fsaRestrictedEvents!)).toHaveLength(3);
  expect(healthKeys.fsa.map(key => replay.state.fsaRestrictedEvents![key]!.context.eventAt.slice(0, 10))).toEqual(["2026-02-03"]);
  expect(healthKeys.medicare.map(key => replay.state.medicareRouteDueCoverage![key]!.kind)).toEqual(["inventory", "inventory"]);
}, 45_000);
