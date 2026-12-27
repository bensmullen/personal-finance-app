import { recordAnnualFinancialFact } from "../../../../src/application/financialFacts.js";
import { addPersonalObject } from "../../../../src/application/personalMvp.js";
import { registerHouseholdSourceSetPublisher } from "../../../../src/application/householdSourceSelection.js";
import { medicareRouteRunScopeVersion, prepareMedicareRouteMonthDescriptor }
  from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { installHealth } from "../jointHousehold/s8FiveBExisting/health.js";
import { family, request, start } from "../jointHousehold/s8FiveBExisting/household.js";
import { installCedarPremium } from "../jointHousehold/s8FiveBExisting/premium.js";
import { scenario } from "../jointHousehold/s8FiveBExisting/scenario.js";
import { bank, uuid } from "../medicareBank/scenario.js";
import { nativeMonthBook } from "../medicareRoutes/nativeMonthScenario.js";
import { published } from "../medicareRoutes/scenario.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { publishCombinedLifecycle } from "./combinedLifecycle.js";

export function installMixedCombinedSession(lifecycle = false) {
  const key = lifecycle ? "ordinary-lifecycle-composition" : "ordinary-mixed-composition";
  const fixture = scenario(key, uuid(lifecycle ? 9182 : 9180), { months: 2, ssa: false, debt: "funded" });
  const context = fixture.runContext;
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const withSeparateBank = addPersonalObject(fixture.model, "Account", bank(), {
    name: "Separate Medicare checking", owner_id: family.household, account_type: "checking", opening_balance: "60.00",
    opening_date: start,
  });
  const withFiling = recordAnnualFinancialFact(withSeparateBank, { id: uuid(9181), field: "filingStatus",
    scope: { householdId: family.household, personId: family.household, taxYear: 2026 },
    value: "married_joint", reconciledSources: [], provenance: "observed" });
  const lifecyclePublication = lifecycle ? publishCombinedLifecycle(withFiling, context) : undefined;
  const premium = installCedarPremium(key, fixture, lifecyclePublication?.model ?? withFiling);
  const model = premium.model;
  const health = installHealth(key, context, model, fixture.bank, "elected", false, "1154.94", premium.inventory);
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
  const publisherId = `synthetic-mixed-cedar-directory:${key}`;
  const modelFingerprint = modeledPayrollKey(model);
  registerHouseholdSourceSetPublisher({ publisherId, select: query => query.modelFingerprint !== modelFingerprint || query.householdId !== family.household ||
    canonicalSerialize(query.context) !== canonicalSerialize(context) ? undefined : ({
    status: "selected", sources: {
      ...lifecyclePublication?.sources,
      benefitSources: { pension: [fixture.pension.selection] }, medicareMonths, fsaCashSource: health.selection,
      fixedIncomeSources: fixture.treasury!.selections,
      consumerDebtSources: fixture.debt!.selection.consumerDebtSources, consumerLoanProfiles: fixture.debt!.selection.liabilityExecutionProfiles,
    },
  }) });
  const message = request(model, 2, uuid(9190), { originalSourceSet: { publisherId, runId } });
  return { fixture, model, message, premium, health, lifecyclePublication };
}
