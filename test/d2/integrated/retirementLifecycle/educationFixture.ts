import { domainId } from "../../../../src/identity/index.js";
import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";
import type { JsonValue, PortableModelEnvelope } from "../../../../src/model/modelVersion.js";
import { createAuthoritativeState, type AuthoritativeState } from "../../../../src/state/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, Quantity, SHARE } from "../../../../src/values/index.js";
import { registerEducationCashOriginals } from "../../../../src/simulation/d2/integration/retirementLifecycle/educationCash.js";
import { registerEducationRothOriginals } from "../../../../src/simulation/d2/integration/retirementLifecycle/educationRoth.js";
import { fixture as makeWithdrawal, replace, allRoles } from "../../education/529/distributionOriginalBinding/fixtures.js";
import { fixture as makeRoth, request as makeRothRequest } from "../../education/529/rothTransfer/sourceBinding/fixtures.js";
import { rothOriginalDigest, type RothOriginal, type RothOriginalPorts, type RothOriginalRole } from "../../../../src/simulation/d2/education/529/rothTransfer/sourceBinding/index.js";
import type { DistributionOriginalPorts } from "../../../../src/simulation/d2/education/529/distributionOriginalBinding/types.js";
import { fixture as createKernel, uuid } from "../retirementCash/scenario.js";

export const parent = domainId("person", uuid(282)), child = domainId("person", uuid(283)), household = domainId("household", uuid(284));
export const source = domainId("account", uuid(285)), plan = domainId("account", uuid(286)), bank = domainId("account", uuid(287));
export const roth = domainId("account", uuid(288)), holding = domainId("position", uuid(289));
export const sibling = domainId("person", uuid(291)), siblingRoth = domainId("account", uuid(292));
export const cashBooks = new Map<string, DistributionOriginalPorts>();
export const rothBooks = new Map<string, RothOriginalPorts>();
registerEducationCashOriginals(run => cashBooks.get(run.runId) ?? {});
registerEducationRothOriginals(run => rothBooks.get(run.runId) ?? {});

type EducationRoster = { householdId: string; ownerId: string; beneficiaryId: string };
const defaultRoster: EducationRoster = { householdId: household, ownerId: parent, beneficiaryId: child };

function replaceIds<T>(value: T, mapping: Readonly<Record<string, string>>): T {
  if (typeof value === "string") return (mapping[value] ?? value) as T;
  if (Array.isArray(value)) return value.map(item => replaceIds(item, mapping)) as T;
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceIds(item, mapping)])) as T;
  return value;
}

function opening(planCash: string, investedValue: string): AuthoritativeState {
  const account = (id: typeof bank, ownerId: typeof parent, kind: "checking" | "retirement" | "other", openingCash: string) =>
    ({ id, ownerId, kind, cash: money(openingCash) });
  return createAuthoritativeState({ accounts: {
    [source]: account(source, parent, "other", planCash), [plan]: account(plan, parent, "other", "0"),
    [bank]: account(bank, parent, "checking", "50.01"), [roth]: account(roth, child, "retirement", "100.02"),
  }, positions: { [holding]: { id: holding, accountId: plan, quantity: Quantity.parse("1", SHARE),
    price: money(investedValue), carryingValue: money(investedValue) } } });
}

export function withdrawal(kind: "qualified_distribution" | "nonqualified_distribution", institution = false,
  terms?: Parameters<typeof makeWithdrawal>[3], planIdentity?: { planId: string; providerId: string; beneficiaryId?: string }, roster = defaultRoster) {
  const document = makeWithdrawal("cash", kind, institution, terms);
  const mapping = { household: roster.householdId, parent: roster.ownerId, child: planIdentity?.beneficiaryId ?? roster.beneficiaryId, "container-cash": plan, "plan-cash-cash": source, "owned-bank": bank,
    ...(planIdentity === undefined ? {} : { "plan-cash": planIdentity.planId, "custodian-cash": planIdentity.providerId }) };
  document.binding = { ...document.binding, identity: replaceIds(document.binding.identity, mapping) };
  for (const role of allRoles) {
    if (!document.binding.originals[role]) continue;
    replace(document, role, original => replaceIds(original, mapping));
  }
  const { identity, event: { gross: _gross, ...event }, originals } = document.binding;
  const state = opening("3000", "7000"), f = createKernel(1, state, "2026-01");
  return { document, f, selection: { scenarioId: f.context.scenarioId, identity, event, originals } };
}

export function trusteeTransfer(months = 1, priorRegularContribution = true, roster = defaultRoster) {
  const request = replaceIds(makeRothRequest("physical"), { "hh-physical": roster.householdId, "parent-physical": roster.ownerId, "child-physical": roster.beneficiaryId,
    "container-physical": plan, "cash-physical": source, "holding-physical": holding, "roth-physical": roth });
  // The ordinary model has a January 1 opening with no same-year IRA usage.
  // The direct-state tests separately exercise reconciliation of prior usage.
  const document = makeRoth(priorRegularContribution ? request : { ...request,
    annualCapacity: { ...request.annualCapacity, used: money("0") },
    compensationCapacity: { ...request.compensationCapacity, used: money("0") },
    usage: { ...request.usage, entries: request.usage.entries.filter(entry => entry.kind !== "regular_ira_contribution") },
  });
  document.originals.trustee = { ...document.originals.trustee, payload: { ...document.originals.trustee.payload,
    allocation: [{ lotId: "old-physical", basisId: "old-basis-physical", basis: money("280.00"), earnings: money("70.01") }] } };
  document.originals.law = { ...document.originals.law, payload: { ...document.originals.law.payload, allocation: "signed_eligible_lot_amounts" } };
  const binding = { ...document.binding, originals: { ...document.binding.originals,
    trustee: { ...document.binding.originals.trustee, digest: rothOriginalDigest(document.originals.trustee) },
    law: { ...document.binding.originals.law, digest: rothOriginalDigest(document.originals.law) } } };
  const state = opening("900", "100.05");
  if (priorRegularContribution) state.contributions = { "regular-physical": { id: "regular-physical", source: "opening", personId: child,
    at: instant("2026-01-05T00:00:00.000Z"), accountId: roth, character: "roth_ira", amount: money("100.02"),
    buckets: [{ identity: `person:${child}:ira_shared:2026`, amount: money("100.02"), annualLimit: money("450.03"), ruleIds: ["ira_annual"] }] } };
  const f = createKernel(months, state, "2026-01");
  return { document, f, selection: { scenarioId: f.context.scenarioId, binding } };
}

/** The second publisher book is internally consistent even in the variants
 * that disagree with the canonical identity or use of the first movement. */
export function laterTrusteeTransfer(first: ReturnType<typeof trusteeTransfer>,
  change: "none" | "beneficiary" | "plan" | "provider" | "owner" | "basis" = "none") {
  const at = civilDate("2026-01-21");
  const request = replaceIds(makeRothRequest("physical"), {
    "2026-01-15": at,
    "hh-physical": household, "parent-physical": change === "owner" ? sibling : parent,
    "child-physical": change === "beneficiary" ? sibling : child,
    "container-physical": plan, "cash-physical": source, "holding-physical": holding,
    "roth-physical": change === "beneficiary" ? siblingRoth : roth,
    ...(change === "plan" ? { "plan-physical": "renamed-plan" } : {}),
    ...(change === "provider" ? { "529-provider": "replacement-trustee" } : {}),
  });
  const earlier = first.selection.binding;
  const wrongBasis = change === "basis";
  const samePlan = change === "none" || wrongBasis;
  const includePrior = change !== "beneficiary" && change !== "provider" && change !== "owner";
  const initialLifetime = request.usage.entries[0]!;
  const priorUse = {
    ...initialLifetime, operationId: earlier.event.operationId, claimId: earlier.event.claimId,
    taxYear: 2026, effectiveAt: earlier.event.effectiveAt, destinationAccountId: earlier.identity.destinationAccountId,
    ownerId: earlier.identity.ownerId, beneficiaryId: earlier.identity.beneficiaryId, planId: earlier.identity.planId,
    providerId: earlier.identity.providerId, amount: money("350.01"), basis: money(wrongBasis ? "280.01" : "280.00"),
    earnings: money(wrongBasis ? "70.00" : "70.01"), source: { ...first.document.originals.plan.payload.plan.source,
      sourceId: "plan-history:first-transfer", asOf: earlier.event.effectiveAt },
  };
  const amount = money("49.95"), oldBasis = money(wrongBasis ? "320.02" : "320.03");
  const published = makeRoth({ ...request, operationId: "transfer-later", claimId: "claim-later", effectiveAt: at, knownAt: at, amount,
    authorization: { ...request.authorization, operationId: "transfer-later", claimId: "claim-later", amount },
    plan: { ...request.plan,
      contributions: request.plan.contributions.map((lot, index) => index === 0 && !samePlan ? { ...lot, principal: oldBasis } : lot),
      snapshot: { ...request.plan.snapshot, at, currentValue: money("650.04"), unencumberedCash: money("549.99"),
        contributionBasis: money(wrongBasis ? "520.04" : "520.05"), earnings: money(wrongBasis ? "130.00" : "129.99") },
    },
    holdings: { ...request.holdings, lots: request.holdings.lots.map((lot, index) => index === 0 ? {
      ...lot, basis: oldBasis, earnings: money(wrongBasis ? "80.02" : "80.01"),
    } : lot) },
    usage: { ...request.usage, at, entries: includePrior ? [initialLifetime, priorUse] : [] },
    annualCapacity: { ...request.annualCapacity, asOf: at, used: money(includePrior ? "350.01" : "0") },
    compensationCapacity: { ...request.compensationCapacity, asOf: at, used: money(includePrior ? "350.01" : "0") },
  });
  const atEvent = <K extends RothOriginalRole>(original: RothOriginal<K>): RothOriginal<K> => ({ ...original, cutoff: at, publishedAt: at });
  const originals = {
    plan: atEvent(published.originals.plan),
    trustee: atEvent({ ...published.originals.trustee, payload: { ...published.originals.trustee.payload,
      allocation: [{ lotId: "old-physical", basisId: "old-basis-physical", basis: money("40.00"), earnings: money("9.95") }] } }),
    law: atEvent({ ...published.originals.law, payload: { ...published.originals.law.payload, allocation: "signed_eligible_lot_amounts" } }),
    annual: atEvent(published.originals.annual),
    compensation: atEvent(published.originals.compensation),
  };
  const pin = <K extends RothOriginalRole>(original: RothOriginal<K>) => ({ providerId: original.providerId, sourceId: original.sourceId,
    version: original.version, digest: rothOriginalDigest(original) });
  const { identity, event } = published.binding;
  const selection = { scenarioId: first.f.context.scenarioId, binding: { identity, event, originals: {
    plan: pin(originals.plan), trustee: pin(originals.trustee), law: pin(originals.law),
    annual: pin(originals.annual), compensation: pin(originals.compensation),
  } } };
  const ports = {
    plan: pin => pin.sourceId === originals.plan.sourceId ? originals.plan : first.document.ports.plan!(pin, earlier.event.effectiveAt),
    trustee: pin => pin.sourceId === originals.trustee.sourceId ? originals.trustee : first.document.ports.trustee!(pin, earlier.event.effectiveAt),
    law: pin => pin.sourceId === originals.law.sourceId ? originals.law : first.document.ports.law!(pin, earlier.event.effectiveAt),
    annual: pin => pin.sourceId === originals.annual.sourceId ? originals.annual : first.document.ports.annual!(pin, earlier.event.effectiveAt),
    compensation: pin => pin.sourceId === originals.compensation.sourceId ? originals.compensation : first.document.ports.compensation!(pin, earlier.event.effectiveAt),
  } satisfies RothOriginalPorts;
  return { selection, ports, originals };
}

export function educationCashAfterRothModel(months = 1, roster = defaultRoster) {
  const { householdId, ownerId, beneficiaryId } = roster;
  const transfer = trusteeTransfer(months, false, roster), cash = cashAfterRoth(transfer);
  const { context } = transfer.f;
  const draft = createSyntheticPersonalDraft();
  const row = (collection: string) => (draft.objects[collection] as readonly Readonly<Record<string, JsonValue>>[])[0]!;
  const account = (id: string, owner: string, accountType: string, balance: string, taxTreatment: string) => ({
    ...row("Account"), account_id: id, owner_id: owner, account_type: accountType,
    opening_date: "2026-01-01", opening_balance: balance, tax_treatment: taxTreatment,
  });
  const model: PortableModelEnvelope = { ...draft, objects: { ...draft.objects,
    Household: [{ ...row("Household"), household_id: householdId, household_type: "family", members: [ownerId, beneficiaryId] }],
    Person: [
      { ...row("Person"), person_id: ownerId, household_id: householdId },
      { ...row("Person"), person_id: beneficiaryId, household_id: householdId, date_of_birth: "2004-01-01" },
    ],
    Account: [
      account(bank, ownerId, "checking", "50.01", "taxable"),
      account(source, ownerId, "529", "900", "tax_free"),
      account(plan, ownerId, "529", "0", "tax_free"),
      account(roth, beneficiaryId, "roth_ira", "100.02", "tax_free"),
    ],
    Investment: [{ ...row("Investment"), investment_id: holding, account_id: plan, quantity: "1",
      price: "100.05", market_value: "100.05", return_model_id: null }],
    Scenario: [{ ...row("Scenario"), scenario_id: context.scenarioId, assumption_ids: [], event_ids: [] }],
    Income: [], Expense: [], Asset: [], Liability: [], Insurance: [], Assumption: [], PrimitiveInstance: [],
  } };
  const request = createHouseholdForecastRequest({
    baseCurrency: "USD", asOf: "2026-01-28", dataCutoff: "2026-01-28", simulationStart: "2026-01-01",
    simulationEnd: context.simulationEnd.slice(0, 10), selectedRootScenarioId: context.scenarioId,
    sameInstantCashFlowOrder: "income_before_expense", cashFlowExecutionAccountId: bank,
    investmentExecutionOwnerId: ownerId, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: ownerId, liabilityExecutionProfiles: [], retirementBindings: [],
    educationCashSource: cash.selection, educationRothSource: transfer.selection,
  }, context.runId);
  return { model, request, transfer, cash };
}

export function cashAfterRoth(transfer: ReturnType<typeof trusteeTransfer>, oneCentOff = false,
  identityChange: Partial<Pick<ReturnType<typeof trusteeTransfer>["selection"]["binding"]["identity"], "beneficiaryId" | "planId" | "providerId">> = {}) {
  const prior = transfer.selection.binding;
  const { document, selection } = withdrawal("nonqualified_distribution", false,
    { effectiveAt: civilDate("2026-01-20"), gross: money("101.03") }, { ...prior.identity, ...identityChange }, prior.identity);
  const provenance = document.originals.plan.payload.plan.source;
  const contributions = transfer.document.originals.plan.payload.plan.contributions.map(lot => ({ ...lot,
    source: { ...provenance, sourceId: lot.fundingOperationId, publishedAt: lot.fundedAt, start: lot.fundedAt, asOf: lot.fundedAt } }));
  const use = { operationId: prior.event.operationId, claimId: prior.event.claimId, destinationAccountId: prior.identity.destinationAccountId,
    effectiveAt: prior.event.effectiveAt, gross: money("350.01"), basisRecovered: money(oneCentOff ? "280.01" : "280.00"),
    earnings: money(oneCentOff ? "70.00" : "70.01") };
  replace(document, "plan", original => ({ ...original, payload: { ...original.payload, priorRothTransfers: [{ ...use,
    source: { ...provenance, sourceId: "plan-history:trustee-transfer", asOf: prior.event.effectiveAt } }],
    lots: [{ lotId: "old-physical", basisId: "old-basis-physical", basis: money(oneCentOff ? "320.02" : "320.03"),
      earnings: money(oneCentOff ? "80.02" : "80.01") },
    { lotId: "recent-physical", basisId: "recent-basis-physical", basis: money("200.02"), earnings: money("49.98") }],
    plan: { ...original.payload.plan, contributions, snapshot: { ...original.payload.plan.snapshot, unencumberedCash: money("549.99"),
      currentValue: money("650.04"), contributionBasis: money(oneCentOff ? "520.04" : "520.05"), earnings: money(oneCentOff ? "130.00" : "129.99") } },
  } }));
  replace(document, "funding", original => ({ ...original, payload: { ...original.payload, entries: contributions.map(lot => ({
    ...original.payload.entries[0]!, lotId: lot.lotId, basisId: lot.basisId, operationId: lot.fundingOperationId, fundedAt: lot.fundedAt,
    bankDebit: lot.principal, planCredit: lot.principal,
  })) } }));
  replace(document, "usage", original => ({ ...original, payload: { ...original.payload, priorRothTransfers: [use] } }));
  return { document, selection: { ...selection, scenarioId: transfer.f.context.scenarioId, originals: document.binding.originals } };
}

export function cashBeforeRoth(transfer: ReturnType<typeof trusteeTransfer>, oneCentOff = false) {
  const { identity } = transfer.selection.binding;
  const { document, selection } = withdrawal("nonqualified_distribution", false,
    { effectiveAt: civilDate("2026-01-10"), gross: money("101.03") }, identity);
  const { plan, holdings } = transfer.document.originals.plan.payload;
  const provenance = document.originals.plan.payload.plan.source;
  const contributions = plan.contributions.map(lot => ({ ...lot,
    source: { ...provenance, sourceId: lot.fundingOperationId, publishedAt: lot.fundedAt, start: lot.fundedAt, asOf: lot.fundedAt } }));
  replace(document, "plan", original => ({ ...original, payload: {
    ...original.payload, lots: holdings.lots.map(({ source: _source, ...lot }) => lot),
    plan: { ...original.payload.plan, contributions, snapshot: { ...original.payload.plan.snapshot,
      unencumberedCash: money("900"), currentValue: money("1000.05"), contributionBasis: money("800.05"), earnings: money("200") } },
  } }));
  replace(document, "funding", original => ({ ...original, payload: { ...original.payload, entries: contributions.map(lot => ({
    ...original.payload.entries[0]!, lotId: lot.lotId, basisId: lot.basisId, operationId: lot.fundingOperationId, fundedAt: lot.fundedAt,
    bankDebit: lot.principal, planCredit: lot.principal,
  })) } }));

  const prior = document.binding.event;
  const postDistributionPlan = { ...plan, distributions: [{ operationId: prior.operationId, claimId: prior.claimId,
    kind: "nonqualified_distribution" as const, paidExpenseId: null, effectiveAt: prior.effectiveAt, gross: money("101.03"),
    basisRecovered: money(oneCentOff ? "80.84" : "80.83"), earnings: money(oneCentOff ? "20.19" : "20.20"),
    source: { ...plan.source, sourceId: "plan-history:cash-withdrawal", asOf: prior.effectiveAt } }],
  snapshot: { ...plan.snapshot, unencumberedCash: money("798.97"), currentValue: money("899.02"),
    contributionBasis: money(oneCentOff ? "719.21" : "719.22"), earnings: money(oneCentOff ? "179.81" : "179.80") } };
  const original = { ...transfer.document.originals.plan, payload: { ...transfer.document.originals.plan.payload,
    plan: postDistributionPlan, holdings: { ...holdings, lots: holdings.lots.map((lot, index) => index !== 0 ? lot : {
      ...lot, basis: money(oneCentOff ? "519.19" : "519.20"), earnings: money(oneCentOff ? "129.83" : "129.82"),
    }) },
  } };
  const binding = transfer.selection.binding;
  return { cashPorts: document.ports, cashSelection: { ...selection, scenarioId: transfer.f.context.scenarioId, originals: document.binding.originals },
    rothPorts: { ...transfer.document.ports, plan: () => original }, rothSelection: { ...transfer.selection, binding: { ...binding,
      originals: { ...binding.originals, plan: { ...binding.originals.plan, digest: rothOriginalDigest(original) } } } } };
}
