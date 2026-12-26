import { expect, it } from "vitest";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { householdEvidenceProof } from "../../../../../src/application/mortgageChartData.js";
import { runCompiledHouseholdProjection } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { money } from "../../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import { uuid } from "../../medicareBank/scenario.js";
import { scenario } from "./scenario.js";
import { at, family } from "./household.js";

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

it.each(["bank_cent", "bank_owner", "history_missing"] as const)(
  "keeps only January when the second pension installment has %s", fault => {
    const fixture = scenario(`pension-installment-${fault}`, uuid(8798), { months: 2, ssa: false, treasury: false });
    const { executable } = fixture.compile();
    fixture.pension.control.secondInstallment = fault;
    const input = { compiled: executable, runContext: fixture.runContext };
    const actual = runCompiledHouseholdProjection(input);
    const independent = reference(input);
    expect(actual).toMatchObject({ status: "incomplete", reachedThrough: at("2026-02-01"), stoppedAt: at("2026-02-01") });
    expect(actual.periods.map(period => period.cash)).toEqual([money("1165.56")]);
    expect(actual.state.accounts[family.checking]?.cash).toEqual(money("1123.50"));
    const proofs = Object.values(actual.state.d2PostedTransactions ?? {});
    expect(proofs).toMatchObject([{ transaction: { type: "pension_income", date: at("2026-01-19") },
      registration: { personId: family.retiree, evidence: { pension: { receiptId: "cedar-receipt:2026-01-19",
        withholding: [{ taxYear: "2026", jurisdiction: "US:FEDERAL", amount: money("37.16") }] } } } }]);
    expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(actual.state));
    expect(canonicalSerialize(independent.periods.map(row => row.transactions)))
      .toBe(canonicalSerialize(actual.periods.map(row => row.transactions)));
  });
