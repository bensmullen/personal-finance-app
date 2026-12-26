import { authorDomainOperation } from "../../../../src/application/compiler/domainMechanics.js";
import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { addPersonalObject, type JsonObject } from "../../../../src/application/personalMvp.js";
import { registerFixedIncomeTipsPublishers } from "../../../../src/simulation/d2/fixedIncome/settlementQualification.js";
import { fsaCashInventoryDigest, registerFsaCashRunPublisher, registerFsaCashSourceProvider, registerFsaMedicalServiceIssuer,
  type FsaCashInventory } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { registerFsaRestrictedOriginalPublisher } from "../../../../src/simulation/d2/integration/healthShared/originals.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { bankPublisher } from "../../fixedIncome/physicalFixture.js";
import { fixture as tipsFixture, pin, publishers } from "../../fixedIncome/tips/originalBinding/fixtures.js";
import { historicalRestrictedCashRun, ids, uuid } from "./scenario.js";

export const treasuryAccount = uuid(340);
export const treasuryHolding = uuid(341);
export function treasuryFsaScenario(mode: "elected" | "no_election" | "sale" | "no_treasury" = "elected") {
  const f = historicalRestrictedCashRun(2);
  const sourceId = `synthetic-fsa-treasury:${mode}`;
  const opening = "2026-01-01";
  const bankAccountId = uuid(342);
  const tips = tipsFixture(sourceId, false, { householdId: ids.household, personId: ids.person,
    wrapperId: treasuryAccount, holdingId: treasuryHolding, bankAccountId }, true);
  const bank = bankPublisher(`synthetic-tips-bank:${mode}`, ids.household, ids.person, bankAccountId);
  const original = f.model.objects.Person![0] as JsonObject;
  const modelWithMember = { ...f.model, objects: { ...f.model.objects,
    Household: f.model.objects.Household!.map(row => ({ ...(row as JsonObject), members: [ids.person, ids.other] })),
    Person: [original, { ...original, person_id: ids.other }],
  } };
  let model = modelWithMember;
  if (mode !== "no_treasury") {
    model = addPersonalObject(model, "Account", bankAccountId, { name: "Coupon checking", account_type: "checking",
      owner_id: ids.person, opening_date: opening, opening_balance: "0" }) as typeof model;
    model = addPersonalObject(model, "Account", treasuryAccount, { name: "Treasury holdings", owner_id: ids.person,
      account_type: "taxable_brokerage", tax_treatment: "taxable", opening_date: opening, opening_balance: "0" }) as typeof model;
    const { lotId } = tips.security.identity;
    model = addPersonalObject(model, "Investment", treasuryHolding, { account_id: treasuryAccount, owner_id: ids.person,
      investment_type: "bond", instrument_subtype: "tips", quantity: "1", cost_basis: "1000", acquisition_date: "2025-07-15",
      tax_lots: [{ id: lotId, acquired: "2025-07-15", quantity: "1", basis: "1000" }] }) as typeof model;
    model = { ...model, objects: { ...model.objects, Investment: model.objects.Investment!.map(row => ({ ...(row as JsonObject), price: "1000", market_value: "1000" })) } } as typeof model;
  }
  if (mode === "sale") model = authorDomainOperation(model, { eventId: uuid(343), effectId: uuid(344), primitiveId: uuid(345),
    name: "Conflicting Treasury sale", date: "2026-02-10", kind: "sale", amount: "1000", quantity: "1", holdingId: treasuryHolding, order: 1 }) as typeof model;
  const elected = mode !== "no_election";
  const inventory: FsaCashInventory = { ...f.inventory, sourceId, scope: { ...f.inventory.scope,
    memberIds: [ids.person, ids.other].sort(), modelFingerprint: modeledPayrollKey(model) },
    sources: elected ? f.inventory.sources : [], stateEvents: elected ? f.inventory.stateEvents! : [],
    memberSelections: [...(elected ? f.inventory.memberSelections! : [{ personId: ids.person, status: "no_election" as const }]),
      { personId: ids.other, status: "no_election" }],
  };
  const digest = fsaCashInventoryDigest(inventory);
  let withdrawn = false;
  registerFsaCashRunPublisher(sourceId, {
    readInventory: id => id === sourceId && !withdrawn ? inventory : undefined,
    readFrontier: id => id === sourceId && !withdrawn ? { sourceId, digest, revision: inventory.revision, scope: inventory.scope, status: "complete" } : undefined,
  });
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", asOf: f.request.asOf, dataCutoff: f.request.dataCutoff,
    simulationStart: opening, simulationEnd: "2026-03-01", sameInstantCashFlowOrder: "income_before_expense",
    selectedRootScenarioId: f.context.scenarioId, cashFlowExecutionAccountId: ids.bank, investmentExecutionOwnerId: ids.person,
    liabilityExecutionOwnerId: ids.person, liabilityExecutionProfiles: [], investmentPurchaseInstructions: [], investmentTransferInstructions: [], retirementBindings: [],
    fsaCashSource: { version: "fsa-cash-run-reference/v2", publisherId: sourceId, sourceId, revision: inventory.revision, digest },
    ...(mode === "no_treasury" ? {} : { fixedIncomeSources: [{ family: "tips", binding: pin(tips), bank: bank.address }] }),
  }, f.request.runIdentity);
  const forecast = mode === "no_treasury" ? { ...request, compiler: { cashFlow: request.compiler.cashFlow!, fsaCashSource: request.compiler.fsaCashSource! } } : request;
  const message = { operation: "baseline_forecast" as const, model, request: forecast, requestId: 1,
    fingerprint: calculationFingerprint("baseline_forecast", model, forecast), performanceContext: {
      runId: forecast.runIdentity, dataClassification: "synthetic" as const, executionLocation: "browser_worker" as const, cacheState: "miss" as const, modelCounts: {},
    } };
  return { message, context: f.context, original: f, tips, bankAccountId, withdraw: (value: boolean) => { withdrawn = value; } };
}

export function installTreasuryFsaPublishers(scenarios: readonly ReturnType<typeof treasuryFsaScenario>[]) {
  const f = scenarios[0]!.original;
  registerFixedIncomeTipsPublishers(publishers(scenarios.map(s => s.tips)));
  registerFsaCashSourceProvider({ lookup: id => id === f.raw.sourceId ? f.raw : undefined });
  registerFsaMedicalServiceIssuer(f.invoice.issuerId, id => id === f.invoice.invoiceId ? f.invoice : undefined);
  registerFsaRestrictedOriginalPublisher({ publisherId: f.publisherId, readActive: query => {
    const original = [f.opening, f.reimbursement, f.close].find(row => row.eventId === query.eventId);
    return original && { original, completeThrough: f.context.dataCutoff };
  } });
}
