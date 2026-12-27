import { expect, it } from "vitest";
import { compileHouseholdKernelForRun, restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { recordAnnualFinancialFact } from "../../../../src/application/financialFacts.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { addPersonalObject } from "../../../../src/application/personalMvp.js";
import { registerHouseholdSourceSetPublisher } from "../../../../src/application/householdSourceSelection.js";
import { medicareRouteRunScopeVersion, prepareMedicareRouteMonthDescriptor }
  from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { replayHouseholdForecastWindow, runCompiledHouseholdProjection } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { authoritativeFsaRestrictedPlan } from "../../../../src/state/index.js";
import { money } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { installHealth } from "../jointHousehold/s8FiveBExisting/health.js";
import { family, request, start } from "../jointHousehold/s8FiveBExisting/household.js";
import { installCedarPremium } from "../jointHousehold/s8FiveBExisting/premium.js";
import { scenario } from "../jointHousehold/s8FiveBExisting/scenario.js";
import { bank, uuid } from "../medicareBank/scenario.js";
import { nativeMonthBook } from "../medicareRoutes/nativeMonthScenario.js";
import { published } from "../medicareRoutes/scenario.js";

it("composes mixed Medicare beside pension, debt, Treasury, a private health premium and FSA in the same selected household", () => {
  const fixture = scenario("ordinary-mixed-composition", uuid(9180), { months: 2, ssa: false, debt: "funded" });
  const context = fixture.runContext;
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const withSeparateBank = addPersonalObject(fixture.model, "Account", bank(), {
    name: "Separate Medicare checking", owner_id: family.household, account_type: "checking", opening_balance: "60.00",
    opening_date: start,
  });
  const withFiling = recordAnnualFinancialFact(withSeparateBank, { id: uuid(9181), field: "filingStatus",
    scope: { householdId: family.household, personId: family.household, taxYear: 2026 },
    value: "married_joint", reconciledSources: [], provenance: "observed" });
  const premium = installCedarPremium("ordinary-mixed-composition", fixture, withFiling);
  const model = premium.model;
  const health = installHealth("ordinary-mixed-composition", context, model, fixture.bank, "elected", false, "1154.94", premium.inventory);
  const observation = { asOf, dataCutoff };
  const book = nativeMonthBook({ commonRunId: runId, publishRunScopes: true, sourceObservation: observation, routeObservation: observation });
  const january = book.author("2026-01", [
    { gross: "1277.81", elected: ["part_b"], ssaParts: ["part_b"], base: { part_b: "91.37" },
      surcharge: { b: "0", d: "0" }, taxWithholding: "28.14" },
    { award: false, elected: ["part_a"], bankPayer: 0, base: { part_a: "20.07" } },
  ], undefined, () => family.benefitBank);
  const february = book.author("2026-02", [{ award: false, elected: [] }, { award: false, elected: [] }]);
  book.install();
  const medicareMonths = [january.input, february.input];
  const months = medicareMonths.map(input => {
    const { descriptor } = prepareMedicareRouteMonthDescriptor(input);
    return { monthKey: descriptor.monthKey, descriptorDigest: descriptor.digest };
  });
  book.publishScope(runId, [{ version: medicareRouteRunScopeVersion, sourceId: "mixed-cedar-source-scope", revisionId: "1",
    issuer: "synthetic-cedar-medicare", publishedAt: published, knownAt: published, status: "active",
    selection: { runId, scenarioId, householdId: family.household, asOf, dataCutoff, simulationStart, simulationEnd, baseCurrency: "USD", months },
  }]);
  const publisherId = "synthetic-mixed-cedar-directory";
  registerHouseholdSourceSetPublisher({ publisherId, select: query => query.context.runId !== runId ? undefined : ({
    status: "selected", sources: {
      benefitSources: { pension: [fixture.pension.selection] }, medicareMonths, fsaCashSource: health.selection,
      fixedIncomeSources: fixture.treasury!.selections,
      consumerDebtSources: fixture.debt!.selection.consumerDebtSources, consumerLoanProfiles: fixture.debt!.selection.liabilityExecutionProfiles,
    },
  }) });
  const message = request(model, 2, uuid(9190), { originalSourceSet: { publisherId, runId } });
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
  const replay = replayHouseholdForecastWindow(cold, fixture.periods[1]!);
  expect(canonicalSerialize(replay.state)).toBe(canonicalSerialize(actual.state));
}, 45_000);
