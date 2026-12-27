import { registerHouseholdSourceSetPublisher } from "../../../../src/application/householdSourceSelection.js";
import type { HouseholdSourceSetAddress } from "../../../../src/application/householdSourceAddress.js";
import { addPersonalObject, deletePersonalObject } from "../../../../src/application/personalMvp.js";
import { medicareRouteRunScopeVersion, prepareMedicareRouteMonthDescriptor }
  from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { USD } from "../../../../src/values/index.js";
import { at, draft, family, horizon, request, start } from "../jointHousehold/s8FiveBExisting/household.js";
import { bank, uuid } from "../medicareBank/scenario.js";
import { nativeMonthBook } from "../medicareRoutes/nativeMonthScenario.js";
import { published } from "../medicareRoutes/scenario.js";

const publisherId = "test-household-directory";
export const sourceSet = (count = 12) => Object.freeze({ publisherId, runId: identity(count) });
export function model(premiumBankCash = "100.00") {
  const withoutPersonAccount = deletePersonalObject(draft(), "Account", bank(1)).draft;
  const householdChecking = (accountId: ReturnType<typeof bank>, opening_balance: string) =>
    ({ accountId, fields: { name: "Medicare premium checking", owner_id: family.household, account_type: "checking",
      opening_date: start, opening_balance } });
  return [householdChecking(bank(), premiumBankCash), householdChecking(bank(1), "42.06")]
    .reduce((draft, { accountId, fields }) => addPersonalObject(draft, "Account", accountId, fields), withoutPersonAccount);
}
export const identity = (count: number) => uuid(8910 + count);

// Build source publications outside the consumer. The only value authored
// through the saved household application is the two-part source-set address.
export function installMedicareSession(lengths: readonly number[] = [1, 12, 24], bindModel = false) {
  const book = nativeMonthBook({ publishRunScopes: true });
  const runs = lengths.map(count => {
    const { periods, end } = horizon(count);
    const context = createRunContext({ runId: runId(identity(count)), scenarioId: scenarioId(family.scenario),
      baseCurrency: USD, simulationStart: at(start), simulationEnd: at(end), asOf: at(start), dataCutoff: at(start) });
    const months = periods.map(({ start }, index) => book.author(start.slice(0, 7), index === 0
      ? [{ gross: "1000.01", ssaParts: ["part_b"], base: { part_b: "77.29", part_d: "44.13" }, surcharge: { b: "0", d: "0" } },
        { award: false, elected: ["part_a"], base: { part_a: "21.09" } }]
      : [{ award: false, elected: index % 2 ? [] : ["part_a"], base: { part_a: "0" } },
        { award: false, elected: [] }], undefined, undefined, [], context.runId));
    return { count, months, context, periods };
  });
  book.install();
  for (const { context: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd }, months } of runs) {
    book.publishScope(runId, [{ version: medicareRouteRunScopeVersion, sourceId: `medicare:${runId}`,
      issuer: "synthetic-medicare-directory", revisionId: "1", status: "active", publishedAt: published, knownAt: published,
      selection: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd, baseCurrency: "USD",
        householdId: family.household, months: months.map(month => {
          const { descriptor } = prepareMedicareRouteMonthDescriptor(month.input);
          return { monthKey: descriptor.monthKey, descriptorDigest: descriptor.digest };
        }) },
    }]);
  }
  const selectionMetrics = { reads: 0, returnedBytes: 0 };
  const directory = { available: true };
  const modelFingerprint = bindModel ? modeledPayrollKey(model()) : undefined;
  registerHouseholdSourceSetPublisher({ publisherId, select: query => {
    const run = runs.find(item => canonicalSerialize(item.context) === canonicalSerialize(query.context));
    if (!directory.available || !run || query.householdId !== family.household || query.modelId !== uuid(8700) ||
        !query.memberIds.includes(family.worker) || !query.memberIds.includes(family.retiree) ||
        (modelFingerprint !== undefined && query.modelFingerprint !== modelFingerprint)) return undefined;
    const sources = { status: "selected" as const, sources: { medicareMonths: run.months.map(month => month.input) } };
    selectionMetrics.reads++;
    selectionMetrics.returnedBytes += new TextEncoder().encode(canonicalSerialize(sources)).byteLength;
    return sources;
  } });
  return { book, runs, selectionMetrics, directory };
}

export const baseline = (draft: ReturnType<typeof model>, count: number, address: HouseholdSourceSetAddress = sourceSet(count)) =>
  request(draft, count, uuid(8999),
    { asOf: start, dataCutoff: start, originalSourceSet: address, forecastLawPolicy: "projected_current_law" });
