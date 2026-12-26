import { authorDomainOperation } from "../../../../src/application/compiler/domainMechanics.js";
import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { addPersonalObject, type JsonObject, type PersonalDraft } from "../../../../src/application/personalMvp.js";
import { registerFixedIncomeEEPublisher, registerFixedIncomeTipsPublishers, type FixedIncomeSelection } from "../../../../src/simulation/d2/fixedIncome/settlementQualification.js";
import type { EESource } from "../../../../src/simulation/d2/fixedIncome/seriesEE/index.js";
import { eeRequestDigest, type EEOriginal } from "../../../../src/simulation/d2/fixedIncome/seriesEE/sourceBinding/index.js";
import { fsaCashInventoryDigest, registerFsaCashRunPublisher, registerFsaCashSourceProvider, registerFsaMedicalServiceIssuer,
  type FsaCashInventory } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { registerFsaRestrictedOriginalPublisher } from "../../../../src/simulation/d2/integration/healthShared/originals.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { civilDate } from "../../../../src/time/index.js";
import { decimal, money, RoundingPolicy } from "../../../../src/values/index.js";
import { bankPublisher } from "../../fixedIncome/physicalFixture.js";
import { fixture as tipsFixture, pin, publishers } from "../../fixedIncome/tips/originalBinding/fixtures.js";
import { historicalRestrictedCashRun, ids, uuid } from "./scenario.js";

export const treasuryAccount = uuid(340);
export const treasuryHolding = uuid(341);
export const eeHolding = uuid(346);
const eePublisher = "synthetic-fsa-treasury-ee-issuer";

/** Independent synthetic issue and redemption terms, using no actual law. */
function seriesEE(tag: string, bankAccountId: string): EEOriginal {
  const dates = ["2025-10-01", "2025-11-01", "2025-12-01", "2026-01-01", "2026-02-01"].map(civilDate);
  const issueMonth = dates[0]!, redeemable = dates[1]!, opening = dates[3]!, end = dates[4]!;
  const effectiveAt = civilDate("2026-01-23");
  const source: EESource = { sourceId: `ee-evidence:${tag}`, ruleSnapshotId: `ee-rule:${tag}`, ruleFamily: "series_ee",
    sourcePublication: "Synthetic issuer schedule", authority: "externally_verified", version: "1", publishedAt: issueMonth,
    asOf: issueMonth, jurisdiction: "US", start: issueMonth, endExclusive: end, projectionStatus: "verified" };
  return { sourceId: `ee-original:${tag}`, version: "1", status: "active", request: {
    lot: { householdId: ids.household, personId: ids.person, beneficiaryId: null, holdingId: eeHolding, wrapperId: treasuryAccount,
      bondId: `bond:${tag}`, lotId: `ee-lot:${tag}`, basisId: `ee-basis:${tag}`, taxBucket: "taxable", stateJurisdiction: "US:synthetic",
      localJurisdiction: "US:synthetic:city",
      fundingAccountId: `ee-purchase:${tag}`, destination: { accountId: bankAccountId, personId: ids.person, wrapperId: treasuryAccount, kind: "wrapper_cash" },
      issueMonth, purchaseDate: issueMonth, acquisitionDate: issueMonth, face: money("200"), purchaseCost: money("100"),
      acquisitionCost: money("100"), treatment: "ordinary_original_owner", source,
      opening: { at: opening, carrying: money("103.03"), purchaseBasis: money("100"), recognizedFederalInterest: money("0"),
        election: "redemption", redeemed: false, source: { ...source, asOf: opening } } },
    period: { start: opening, endExclusive: end }, effectiveAt, knownAt: effectiveAt, action: "redemption",
    rule: { issueMonth, source, method: "fixed_issue_schedule", posting: "monthly_interest_rounded_then_capitalized",
      interestRounding: new RoundingPolicy(2, "half_up"), capitalizationMonths: 1, stopAccruingAt: end,
      firstRedeemableAt: redeemable, penalty: { endExclusive: redeemable, forfeitureMonths: 1, treatment: "last_monthly_interest_only" },
      guarantee: null, schedule: dates.slice(0, -1).map((start, i) => ({ start, endExclusive: dates[i + 1]!,
        periodRate: decimal("0.01"), capitalize: true, source })) },
    taxRules: [{ source, issueMonth, election: "redemption", treatment: "federal_interest_less_previously_recognized" },
      { source: { ...source, sourceId: `${source.sourceId}:state`, jurisdiction: "US:synthetic" }, issueMonth,
        election: "redemption", treatment: "state_local_exempt" },
      { source: { ...source, sourceId: `${source.sourceId}:local`, jurisdiction: "US:synthetic:city" }, issueMonth,
        election: "redemption", treatment: "state_local_exempt" }],
    redemptionQuote: { quoteId: `redemption:${tag}`, at: effectiveAt, amount: money("103.03"), source: { ...source, asOf: effectiveAt } },
  } };
}

export function treasuryFsaScenario(mode: "elected" | "no_election" | "sale" | "no_treasury" = "elected") {
  const f = historicalRestrictedCashRun(2);
  const sourceId = `synthetic-fsa-treasury:${mode}`;
  const opening = "2026-01-01";
  const bankAccountId = uuid(342);
  const tips = tipsFixture(sourceId, false, { householdId: ids.household, personId: ids.person,
    wrapperId: treasuryAccount, holdingId: treasuryHolding, bankAccountId }, true);
  const ee = seriesEE(sourceId, bankAccountId);
  const bank = bankPublisher(`synthetic-tips-bank:${mode}`, ids.household, ids.person, bankAccountId);
  const { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } = ee.request.lot;
  const selectedEE: FixedIncomeSelection = { family: "series_ee", publisherId: eePublisher, bank: bank.address, binding: {
    occurrenceId: ee.sourceId, sourceId: ee.sourceId, sourceVersion: ee.version, digest: eeRequestDigest(ee.request),
    identity: { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate },
    action: ee.request.action, effectiveAt: ee.request.effectiveAt,
    knownAt: ee.request.knownAt, period: ee.request.period,
  } };
  const base: PersonalDraft = f.model;
  const original = base.objects.Person![0] as JsonObject;
  let model: PersonalDraft = { ...base, objects: { ...base.objects,
    Household: base.objects.Household!.map(row => ({ ...(row as JsonObject), members: [ids.person, ids.other] })),
    Person: [original, { ...original, person_id: ids.other }],
  } };
  if (mode !== "no_treasury") {
    model = addPersonalObject(model, "Account", bankAccountId, { name: "Coupon checking", account_type: "checking",
      owner_id: ids.person, opening_date: opening, opening_balance: "0" });
    model = addPersonalObject(model, "Account", treasuryAccount, { name: "Treasury holdings", owner_id: ids.person,
      account_type: "taxable_brokerage", tax_treatment: "taxable", opening_date: opening, opening_balance: "0" });
    model = addPersonalObject(model, "Investment", treasuryHolding, { account_id: treasuryAccount, owner_id: ids.person,
      investment_type: "bond", instrument_subtype: "tips", quantity: "1", cost_basis: "1000", acquisition_date: "2025-07-15",
      tax_lots: [{ id: tips.security.identity.lotId, acquired: "2025-07-15", quantity: "1", basis: "1000" }] });
    model = addPersonalObject(model, "Investment", eeHolding, { account_id: treasuryAccount, owner_id: ids.person,
      investment_type: "bond", instrument_subtype: "series_ee", quantity: "1", cost_basis: "100", acquisition_date: "2025-10-01",
      tax_lots: [{ id: ee.request.lot.lotId, acquired: "2025-10-01", quantity: "1", basis: "100" }] });
    model = { ...model, objects: { ...model.objects, Investment: model.objects.Investment!.map(value => {
      const row = value as JsonObject, price = row.investment_id === eeHolding ? "103.03" : "1000";
      return { ...row, price, market_value: price };
    }) } };
  }
  if (mode === "sale") model = authorDomainOperation(model, { eventId: uuid(343), effectId: uuid(344), primitiveId: uuid(345),
    name: "Conflicting Treasury sale", date: "2026-02-10", kind: "sale", amount: "1000", quantity: "1", holdingId: treasuryHolding, order: 1 });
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
    ...(mode === "no_treasury" ? {} : { fixedIncomeSources: [{ family: "tips", binding: pin(tips), bank: bank.address }, selectedEE] }),
  }, f.request.runIdentity);
  const forecast = mode === "no_treasury" ? { ...request, compiler: { cashFlow: request.compiler.cashFlow!, fsaCashSource: request.compiler.fsaCashSource! } } : request;
  const message = { operation: "baseline_forecast" as const, model, request: forecast, requestId: 1,
    fingerprint: calculationFingerprint("baseline_forecast", model, forecast), performanceContext: {
      runId: forecast.runIdentity, dataClassification: "synthetic" as const, executionLocation: "browser_worker" as const, cacheState: "miss" as const, modelCounts: {},
    } };
  return { message, context: f.context, original: f, tips, ee, bankAccountId, withdraw: (value: boolean) => { withdrawn = value; } };
}

export function installTreasuryFsaPublishers(scenarios: readonly ReturnType<typeof treasuryFsaScenario>[]) {
  const f = scenarios[0]!.original;
  registerFixedIncomeTipsPublishers(publishers(scenarios.map(s => s.tips)));
  registerFixedIncomeEEPublisher(eePublisher, id => scenarios.find(s => s.ee.sourceId === id)?.ee);
  registerFsaCashSourceProvider({ lookup: id => id === f.raw.sourceId ? f.raw : undefined });
  registerFsaMedicalServiceIssuer(f.invoice.issuerId, id => id === f.invoice.invoiceId ? f.invoice : undefined);
  registerFsaRestrictedOriginalPublisher({ publisherId: f.publisherId, readActive: query => {
    const original = [f.opening, f.reimbursement, f.close].find(row => row.eventId === query.eventId);
    return original && { original, completeThrough: f.context.dataCutoff };
  } });
}
