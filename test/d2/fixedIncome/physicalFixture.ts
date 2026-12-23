import { domainId } from "../../../src/identity/index.js";
import { createAuthoritativeState, type FixedIncomePositionBasis } from "../../../src/state/index.js";
import { registerHouseholdBankOriginalProvider, type HouseholdBankOriginal } from "../../../src/simulation/d2/integration/householdBank/index.js";
import { createHouseholdFixedIncomeParticipant } from "../../../src/simulation/d2/fixedIncome/household.js";
import type { FixedIncomeRunScope, FixedIncomeSelection } from "../../../src/simulation/d2/fixedIncome/settlementQualification.js";
import { compileHouseholdKernel, runCompiledHouseholdProjection, runHouseholdForecastSummary, type HouseholdKernelParticipant } from "../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../src/simulation/r3/referenceHouseholdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../src/simulation/period.js";
import { createRunContext } from "../../../src/simulation/run.js";
import { instant, type CivilDate } from "../../../src/time/index.js";
import { money, Quantity, Unit, USD } from "../../../src/values/index.js";
import { createSyntheticPersonalDraft } from "../../../src/application/index.js";
import type { JsonObject, PersonalDraft } from "../../../src/application/personalMvp.js";
import { createHouseholdForecastRequest, runPersonalHouseholdForecast } from "../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../src/application/interactiveForecast.js";
import { executeForecastWorkerRequest } from "../../../ui/forecast/execute.js";
import { householdEvidenceProof } from "../../../src/application/mortgageChartData.js";
import { createHouseholdTaxParticipant } from "../../../src/simulation/tax/participant.js";
import { createFundingPolicy, fundingPolicyId } from "../../../src/funding/index.js";
import { taxRule } from "../../fixtures/t1aTaxRules.js";

export const workerOwner = { householdId: "90000000-0000-4000-8000-000000000002",
  personId: "90000000-0000-4000-8000-000000000003", bankAccountId: "90000000-0000-4000-8000-000000000004",
  wrapperId: "90000000-0000-4000-8000-000000000015", holdingId: "90000000-0000-4000-8000-000000000016" };
export const physicalOwner = { householdId: "91000000-0000-4000-8000-000000000002",
  personId: "91000000-0000-4000-8000-000000000003", bankAccountId: "91000000-0000-4000-8000-000000000004",
  wrapperId: "91000000-0000-4000-8000-000000000015", holdingId: "91000000-0000-4000-8000-000000000016" };
export const physicalEEOwner = { ...physicalOwner, holdingId: "91000000-0000-4000-8000-000000000017" };
const syntheticRunId = "91000000-0000-4000-8000-000000000030";

export function runFor(start: CivilDate, effective: CivilDate, end: CivilDate) {
  const at = instant(`${effective}T00:00:00.000Z`);
  return { runId: domainId("run", syntheticRunId), scenarioId: domainId("scenario", "91000000-0000-4000-8000-000000000011"),
    asOf: at, dataCutoff: at, simulationStart: instant(`${start}T00:00:00.000Z`),
    simulationEnd: instant(`${end}T00:00:00.000Z`) };
}

export function openingState(owner: string, holding: string, value: string, fixedIncome: FixedIncomePositionBasis) {
  const wrapper = domainId("account", physicalOwner.wrapperId), bank = domainId("account", physicalOwner.bankAccountId);
  const id = domainId("position", holding);
  return createAuthoritativeState({ accounts: {
    [wrapper]: { id: wrapper, kind: "brokerage", ownerId: domainId("person", owner), cash: money("0") },
    [bank]: { id: bank, kind: "checking", ownerId: domainId("person", owner), cash: money("25") },
  }, positions: { [id]: { id, accountId: wrapper, quantity: Quantity.parse("1", Unit.of("bond")),
    price: money(value), carryingValue: money(value), fixedIncome } } });
}

export function bankPublisher(publisherId: string, householdId: string, personId: string, bankAccountId = physicalOwner.bankAccountId,
  accountOwner: "person" | "household" = "person") {
  const sourceId = "synthetic-bank-credit";
  const common = { revisionId: "v1", publishedAt: instant("2019-01-01T00:00:00.000Z"),
    knownAt: instant("2019-01-01T00:00:00.000Z"), effectiveFrom: instant("2019-01-01T00:00:00.000Z"),
    effectiveUntil: instant("2030-01-01T00:00:00.000Z"), status: "active" as const };
  const originals: HouseholdBankOriginal[] = [
    { ...common, sourceId: "bank-title", kind: "account", bankAccountId, accountKind: "checking", owner: { kind: accountOwner, id: accountOwner === "person" ? personId : householdId } },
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

export function scheduledExecution(state: ReturnType<typeof openingState>, selection: FixedIncomeSelection,
  scope: FixedIncomeRunScope, end: string, executionMonths: number,
  taxOwner: "canonical" | "absent" | "wrong" | "wrong-household" | "lookalike" | "qualified" = "canonical",
  additional: readonly HouseholdKernelParticipant[] = []) {
  const run = { ...scope, simulationEnd: instant(`${end}T00:00:00.000Z`) };
  const runContext = createRunContext({ ...run, baseCurrency: USD });
  const identity = selection.binding.identity;
  const taxHousehold = taxOwner === "wrong-household" ? workerOwner.householdId : identity.householdId;
  const year = run.simulationStart.slice(0, 4), nextYear = String(Number(year) + 1);
  const account = domainId("account", physicalOwner.bankAccountId);
  const qualified = taxOwner === "qualified";
  const federal = taxRule(1, { jurisdiction: "US:FEDERAL", effectiveFrom: instant(`${year}-01-01T00:00:00.000Z`),
    effectiveUntil: instant(`${nextYear}-01-01T00:00:00.000Z`), income: { ...taxRule().income!, standardDeduction: money("0") } });
  const tax = createHouseholdTaxParticipant({ catalog: qualified ? [federal] : [], ownerId: domainId("household", taxHousehold),
    filingStatuses: { [year]: { householdId: taxHousehold, taxYear: year, status: "known", value: "single", sources: [] } },
    benefitPeople: [{ personId: taxOwner === "wrong" ? workerOwner.personId : identity.personId, eligibility: [], residence: qualified ? [{
      effective_date: `${year}-01-01`, state_jurisdiction: selection.family === "tips" ? "US:synthetic" : "US:STATE",
      ...(selection.family === "tips" ? {} : { local_jurisdiction: "US:STATE:CITY" }),
    }] : [] }], incomes: [], eligibility: [], payments: [], diagnostics: [],
    ...(qualified ? { refundAccountId: account, fundingPolicy: createFundingPolicy({ id: fundingPolicyId("fixed-income-tax"),
      orderedSources: [{ kind: "cash_account", accountId: account }], allowPartial: false, insufficientFundsBehavior: "unfunded" }),
      settlements: [{ id: "fixed-income-federal-final", jurisdiction: "US:FEDERAL", taxYear: year, at: instant(`${nextYear}-04-15T00:00:00.000Z`) }] } : {}) });
  const selectedTax = taxOwner === "lookalike" ? { ...tax } : tax;
  const compiled = { participants: [createHouseholdFixedIncomeParticipant({ run, events: [selection] }),
    ...(taxOwner === "absent" ? [] : [selectedTax]), ...additional],
    reconciledOpeningState: state, reconciledPrimitiveState: createPrimitiveRuntimeStateStore({}),
    scenarioIdentity: run.scenarioId, executionMonths, scenarioBindings: {} };
  const optimized = () => runCompiledHouseholdProjection({ compiled, runContext });
  const independent = () => reference({ compiled, runContext });
  const summary = () => runHouseholdForecastSummary({ kernel: compileHouseholdKernel(compiled, run.simulationStart), runContext });
  return { optimized, independent, summary };
}

export function scheduledRuns(state: ReturnType<typeof openingState>, selection: FixedIncomeSelection,
  scope: FixedIncomeRunScope, end: string, executionMonths: number) {
  const { optimized, independent, summary } = scheduledExecution(state, selection, scope, end, executionMonths);
  return { optimized: optimized(), independent: independent(), summary: summary() };
}

/** Authored model facts are independent literal opening amounts; publisher
 * references are passed through the normal application request. */
export function workerRun(selection: FixedIncomeSelection, openingValue: string, basis: string, purchaseDate: string,
  start: string, end: string, asOf: string, events: readonly FixedIncomeSelection[] = [selection]) {
  const original = createSyntheticPersonalDraft();
  const account = original.objects.Account![0] as JsonObject;
  const investment = original.objects.Investment![0] as JsonObject;
  const scenario = original.objects.Scenario![0] as JsonObject;
  const model: PersonalDraft = { ...original, objects: { ...original.objects,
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
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", fixedIncomeSources: events, asOf, dataCutoff: asOf,
    simulationStart: start, simulationEnd: end, sameInstantCashFlowOrder: "income_before_expense",
    cashFlowExecutionAccountId: workerOwner.bankAccountId, investmentExecutionOwnerId: workerOwner.personId,
    investmentTransferInstructions: [], investmentPurchaseInstructions: [], liabilityExecutionOwnerId: workerOwner.personId,
    liabilityExecutionProfiles: [], retirementBindings: [], selectedRootScenarioId: "90000000-0000-4000-8000-000000000011",
  }, syntheticRunId);
  const response = executeForecastWorkerRequest({ operation: "baseline_forecast", model, request, requestId: 1,
    fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: {
      runId: request.runIdentity, dataClassification: "synthetic", executionLocation: "browser_worker", cacheState: "miss", modelCounts: {},
    } }, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) {
    const direct = runPersonalHouseholdForecast(model, request);
    if (direct.status === "unavailable") throw new Error(`Synthetic fixed-income worker baseline unavailable: ${direct.diagnostics.map(issue => issue.code).join(", ")} ${direct.message}`);
    throw new Error(`Synthetic fixed-income worker baseline unavailable: direct status ${direct.status}, worker outcome ${response.outcome}`);
  }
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
