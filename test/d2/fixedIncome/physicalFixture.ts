import { domainId } from "../../../src/identity/index.js";
import { createAuthoritativeState, type FixedIncomePositionBasis } from "../../../src/state/index.js";
import { registerHouseholdBankOriginalProvider, type HouseholdBankOriginal } from "../../../src/simulation/d2/integration/householdBank/index.js";
import { createHouseholdFixedIncomeParticipant } from "../../../src/simulation/d2/fixedIncome/household.js";
import type { FixedIncomeRunScope, FixedIncomeSelection } from "../../../src/simulation/d2/fixedIncome/settlementQualification.js";
import { compileHouseholdKernel, runCompiledHouseholdProjection, runHouseholdForecastSummary } from "../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../src/simulation/r3/referenceHouseholdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../src/simulation/period.js";
import { createRunContext } from "../../../src/simulation/run.js";
import { instant, type CivilDate } from "../../../src/time/index.js";
import { money, Quantity, Unit, USD } from "../../../src/values/index.js";
import { createSyntheticPersonalDraft } from "../../../src/application/index.js";
import type { JsonObject } from "../../../src/application/personalMvp.js";
import { createHouseholdForecastRequest } from "../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../src/application/interactiveForecast.js";
import { executeForecastWorkerRequest } from "../../../ui/forecast/execute.js";
import { householdEvidenceProof } from "../../../src/application/mortgageChartData.js";

export const workerOwner = { householdId: "90000000-0000-4000-8000-000000000002",
  personId: "90000000-0000-4000-8000-000000000003", bankAccountId: "90000000-0000-4000-8000-000000000004",
  wrapperId: "90000000-0000-4000-8000-000000000015", holdingId: "90000000-0000-4000-8000-000000000016" };

export function runFor(start: CivilDate, effective: CivilDate, end: CivilDate) {
  const at = instant(`${effective}T00:00:00.000Z`);
  return { runId: domainId("run", "fixed-income-synthetic-run"), scenarioId: domainId("scenario", "fixed-income-synthetic-scenario"),
    asOf: at, dataCutoff: at, simulationStart: instant(`${start}T00:00:00.000Z`),
    simulationEnd: instant(`${end}T00:00:00.000Z`) };
}

export function openingState(owner: string, holding: string, value: string, fixedIncome: FixedIncomePositionBasis) {
  const wrapper = domainId("account", "wrapper"), bank = domainId("account", "wrapper-cash");
  const id = domainId("position", holding);
  return createAuthoritativeState({ accounts: {
    [wrapper]: { id: wrapper, kind: "brokerage", ownerId: domainId("person", owner), cash: money("0") },
    [bank]: { id: bank, kind: "checking", ownerId: domainId("person", owner), cash: money("25") },
  }, positions: { [id]: { id, accountId: wrapper, quantity: Quantity.parse("1", Unit.of("bond")),
    price: money(value), carryingValue: money(value), fixedIncome } } });
}

export function bankPublisher(publisherId: string, householdId: string, personId: string, bankAccountId = "wrapper-cash") {
  const sourceId = "synthetic-bank-credit";
  const common = { revisionId: "v1", publishedAt: instant("2019-01-01T00:00:00.000Z"),
    knownAt: instant("2019-01-01T00:00:00.000Z"), effectiveFrom: instant("2019-01-01T00:00:00.000Z"),
    effectiveUntil: instant("2030-01-01T00:00:00.000Z"), status: "active" as const };
  const originals: HouseholdBankOriginal[] = [
    { ...common, sourceId: "bank-title", kind: "account", bankAccountId, accountKind: "checking", owner: { kind: "person", id: personId } },
    { ...common, sourceId: "household-title", kind: "household", householdId },
    { ...common, sourceId: "membership-title", kind: "membership", householdId, personId },
    { ...common, sourceId: "credit-permission", kind: "permission", householdId, personId, bankAccountId, direction: "credit" },
  ];
  let reads = 0, withdrawAt = Infinity;
  registerHouseholdBankOriginalProvider({ publisherId, readOriginals: query => {
    reads++;
    if (query.sourceId !== sourceId || reads >= withdrawAt) return undefined;
    return { version: "household-bank-original-inventory/v1", publisherId, query, checkedAt: query.context.asOf,
      completeThrough: query.context.dataCutoff, completeness: "complete", originals };
  } });
  return { address: { publisherId, sourceId }, withdrawAfterNextRead: () => { withdrawAt = reads + 2; },
    withdraw: () => { withdrawAt = reads + 1; },
    restore: () => { withdrawAt = Infinity; } };
}

export function scheduledRuns(state: ReturnType<typeof openingState>, selection: FixedIncomeSelection,
  scope: FixedIncomeRunScope, end: string, executionMonths: number) {
  const run = { ...scope, simulationEnd: instant(`${end}T00:00:00.000Z`) };
  const runContext = createRunContext({ ...run, baseCurrency: USD });
  const compiled = { participants: [createHouseholdFixedIncomeParticipant({ run, events: [selection] })],
    reconciledOpeningState: state, reconciledPrimitiveState: createPrimitiveRuntimeStateStore({}),
    scenarioIdentity: run.scenarioId, executionMonths, scenarioBindings: {} };
  const optimized = runCompiledHouseholdProjection({ compiled, runContext });
  const independent = reference({ compiled, runContext });
  const summary = runHouseholdForecastSummary({ kernel: compileHouseholdKernel(compiled, run.simulationStart), runContext });
  return { optimized, independent, summary };
}

/** Authored model facts are independent literal opening amounts; publisher
 * references are passed through the normal application request. */
export function workerRun(selection: FixedIncomeSelection, openingValue: string, basis: string, purchaseDate: string,
  start: string, end: string, asOf: string) {
  const original = createSyntheticPersonalDraft();
  const account = original.objects.Account![0] as JsonObject;
  const investment = original.objects.Investment![0] as JsonObject;
  const scenario = original.objects.Scenario![0] as JsonObject;
  const model = { ...original, objects: { ...original.objects,
    Income: [], Expense: [], Asset: [], Liability: [], Event: [], PrimitiveInstance: [], Assumption: [],
    Account: [{ ...account, opening_balance: "25", opening_date: start, transaction_ids: [], return_model_id: null },
      { ...account, account_id: workerOwner.wrapperId, name: "Synthetic Treasury holdings", account_type: "taxable_brokerage",
        opening_balance: "0", opening_date: start, tax_treatment: "taxable", transaction_ids: [], return_model_id: null }],
    Investment: [{ ...investment, investment_id: workerOwner.holdingId, owner_id: workerOwner.personId,
      account_id: workerOwner.wrapperId, asset_id: null, investment_type: "bond", instrument_subtype: selection.family,
      quantity: "1", price: openingValue, market_value: openingValue, cost_basis: basis, acquisition_date: purchaseDate,
      expected_return: null, volatility: null, contribution_model_id: null, return_model_id: null, rebalancing_rule_id: null,
      tax_lots: [{ id: selection.binding.identity.lotId, acquired: purchaseDate, quantity: "1", basis }] }],
    Scenario: [{ ...scenario, start_date: start, end_date: end, assumption_ids: [], event_ids: [] }],
  } };
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", fixedIncomeSources: [selection], asOf, dataCutoff: asOf,
    simulationStart: start, simulationEnd: end, sameInstantCashFlowOrder: "income_before_expense",
    cashFlowExecutionAccountId: workerOwner.bankAccountId, investmentExecutionOwnerId: workerOwner.personId,
    investmentTransferInstructions: [], investmentPurchaseInstructions: [], liabilityExecutionOwnerId: workerOwner.personId,
    liabilityExecutionProfiles: [], retirementBindings: [], selectedRootScenarioId: "90000000-0000-4000-8000-000000000011",
  }, "fixed-income-worker-run");
  const response = executeForecastWorkerRequest({ operation: "baseline_forecast", model, request, requestId: 1,
    fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: {
      runId: request.runIdentity, dataClassification: "synthetic", executionLocation: "browser_worker", cacheState: "miss", modelCounts: {},
    } }, { now: () => 0 });
  return { response, model, request };
}

export function workerMonthly(run: ReturnType<typeof workerRun>, afterProjected?: () => void) {
  const { response, model } = run;
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Worker baseline unavailable");
  const { points, diagnosticCatalogs } = response.result;
  const basis = householdEvidenceProof(points);
  const point = points.at(-1)!;
  const fingerprint = point.traceRefs.find(ref => ref.replayArtifact !== undefined)?.traceId;
  if (!basis || !fingerprint) throw new Error("Worker baseline evidence missing");
  return executeForecastWorkerRequest({ operation: "monthly_evidence", requestId: 2, fingerprint,
    startIndex: points.length - 1, liabilityId: "", points: [point], source: { basis, model,
      ...(diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs }) } }, { now: () => 0 }, progress => {
    if (progress.outcome === "progress" && progress.phase === "projected") afterProjected?.();
  });
}
