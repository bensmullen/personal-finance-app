import { expect, it } from "vitest";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { householdEvidenceProof } from "../../../../../src/application/mortgageChartData.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import { uuid } from "../../medicareBank/scenario.js";
import { scenario } from "./scenario.js";

it("reports a selected v2 pension unavailable without independently installed frontier ports", () => {
  const fixture = scenario("pension-no-frontiers", uuid(8795), { pensionFrontiers: false, ssa: false, treasury: false });
  expect(executeForecastWorkerRequest(fixture.message, { now: () => 0 })).toMatchObject({
    outcome: "result", result: { status: "unavailable", diagnostics: [
      expect.objectContaining({ code: "PENSION_PUBLISHER_FRONTIER_UNSUPPORTED" }),
    ] },
  });
});

it.each(["bank", "history"] as const)("invalidates admitted pension replay when the %s publisher revises its inventory", role => {
  const fixture = scenario(`pension-revision-${role}`, uuid(role === "bank" ? 8796 : 8797), {
    months: 2, ssa: false, treasury: false,
  });
  const response = executeForecastWorkerRequest(fixture.message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
  expect(response.result.points.map(row => row.cash.amount)).toEqual(["1165.56", "1867.87"]);
  const wire = JSON.parse(JSON.stringify(householdEvidenceProof(response.result.points)));
  const admitted = restoreHouseholdForecastEvidence(wire, fixture.model);
  expect(restoreHouseholdForecastEvidence(wire, fixture.model)).toBe(admitted);
  if (role === "bank") fixture.pension.reviseBank("superseding");
  else fixture.pension.reviseHistory("withdrawn");
  expect(() => restoreHouseholdForecastEvidence(wire, fixture.model)).toThrow();
  expect(() => restoreHouseholdForecastEvidence(JSON.parse(JSON.stringify(wire)), fixture.model)).toThrow();
});
