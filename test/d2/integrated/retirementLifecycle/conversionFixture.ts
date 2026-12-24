import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";
import { scenarioId, runId } from "../../../../src/simulation/run.js";
import { iraConversionDigest, registerIraConversionOriginals, type IraConversionOriginal } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversion.js";
import type { ConversionRole, IraConversionSelection } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversionSelection.js";
import { civilDate, instant, utcMonthlyPeriods } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { uuid } from "../retirementCash/scenario.js";

type Book = { readonly [K in ConversionRole]: IraConversionOriginal<K> };
export const conversionBooks = new Map<string, Book>();
registerIraConversionOriginals({
  custody: (_pin, scope, observation) => read("custody", scope.runId, observation),
  instruction: (_pin, scope, observation) => read("instruction", scope.runId, observation),
  permission: (_pin, scope, observation) => read("permission", scope.runId, observation),
  history: (_pin, scope, observation) => read("history", scope.runId, observation),
});
function read<K extends ConversionRole>(role: K, run: string, { asOf, dataCutoff }: { asOf: ReturnType<typeof instant>; dataCutoff: ReturnType<typeof instant> }) {
  const original = conversionBooks.get(run)?.[role];
  return original && { original, checkedAt: asOf, completeThrough: dataCutoff };
}

export function conversionModel(months = 1, publish = true) {
  const modelBase = createSyntheticPersonalDraft();
  const template = (modelBase.objects.Account as readonly Record<string, unknown>[])[0]!;
  const householdId = "90000000-0000-4000-8000-000000000002", personId = "90000000-0000-4000-8000-000000000003";
  const bank = "90000000-0000-4000-8000-000000000004", sourceAccountId = uuid(318), destinationAccountId = uuid(319);
  const root = scenarioId("90000000-0000-4000-8000-000000000011");
  const start = instant("2026-01-01T00:00:00.000Z"), cutoff = instant("2026-01-28T00:00:00.000Z");
  const run = { runId: runId(uuid(320 + months)), scenarioId: root, asOf: cutoff, dataCutoff: cutoff,
    simulationStart: start, simulationEnd: utcMonthlyPeriods(start, months).at(-1)!.end };
  const event: Omit<IraConversionSelection, "originals"> = { scenarioId: root, householdId, personId, sourceAccountId, destinationAccountId,
    sourceFamily: "traditional_ira", effectiveAt: civilDate("2026-01-15"), operationId: `synthetic-ira-conversion-${months}` };
  const original = <K extends ConversionRole>(role: K, payload: IraConversionOriginal<K>["payload"]): IraConversionOriginal<K> => ({
    role, publisherId: `synthetic-${role}`, sourceId: `${event.operationId}:${role}`, revisionId: "v1", scope: { ...event, ...run },
    publishedAt: instant("2026-01-15T00:00:00.000Z"), knownAt: instant("2026-01-15T00:00:00.000Z"), status: "active", payload,
  });
  const book: Book = {
    custody: original("custody", { sourceOwnerId: personId, destinationOwnerId: personId, sourceFamily: "traditional_ira",
      destinationFamily: "roth_ira", sourceCashBefore: money("800.20"), destinationCashBefore: money("100.13"), cash: "settled_unencumbered" }),
    instruction: original("instruction", { authorizationId: "synthetic-conversion-order", claimId: "synthetic-custody-claim",
      gross: money("426.37"), withholding: money("0"), route: "direct_trustee", signedBy: "synthetic-instruction" }),
    permission: original("permission", { permission: "permitted", ruleId: "synthetic-direct-custody-rule", route: "direct_trustee" }),
    history: original("history", { coverage: "complete_person_year_conversion_usage", rows: [] }),
  };
  if (publish) conversionBooks.set(run.runId, book);
  const pin = <K extends ConversionRole>(o: IraConversionOriginal<K>) => ({ publisherId: o.publisherId, sourceId: o.sourceId,
    revisionId: o.revisionId, digest: iraConversionDigest(o) });
  const selection: IraConversionSelection = { ...event, originals: { custody: pin(book.custody), instruction: pin(book.instruction),
    permission: pin(book.permission), history: pin(book.history) } };
  const model = { ...modelBase, objects: { ...modelBase.objects, Account: [
    { ...template, account_id: bank, owner_id: personId, opening_date: "2026-01-01", opening_balance: "50.01" },
    { ...template, account_id: sourceAccountId, owner_id: personId, opening_date: "2026-01-01", opening_balance: "800.20",
      account_type: "traditional_ira", tax_treatment: "tax_deferred" },
    { ...template, account_id: destinationAccountId, owner_id: personId, opening_date: "2026-01-01", opening_balance: "100.13",
      account_type: "roth_ira", tax_treatment: "tax_free" },
  ] as never, Income: [], Expense: [], Investment: [], Liability: [], Asset: [], PrimitiveInstance: [] } };
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", asOf: "2026-01-28", dataCutoff: "2026-01-28",
    simulationStart: "2026-01-01", simulationEnd: run.simulationEnd.slice(0, 10), selectedRootScenarioId: root,
    sameInstantCashFlowOrder: "income_before_expense", cashFlowExecutionAccountId: bank,
    investmentExecutionOwnerId: personId, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: personId, liabilityExecutionProfiles: [], retirementBindings: [], iraConversionSource: selection }, run.runId);
  return { run, book, selection, model, request };
}
