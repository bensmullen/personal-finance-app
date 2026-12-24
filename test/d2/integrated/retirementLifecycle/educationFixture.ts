import { domainId } from "../../../../src/identity/index.js";
import { createAuthoritativeState, type AuthoritativeState } from "../../../../src/state/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, Quantity, SHARE } from "../../../../src/values/index.js";
import { registerEducationCashOriginals } from "../../../../src/simulation/d2/integration/retirementLifecycle/educationCash.js";
import { registerEducationRothOriginals } from "../../../../src/simulation/d2/integration/retirementLifecycle/educationRoth.js";
import { fixture as makeWithdrawal, replace, allRoles } from "../../education/529/distributionOriginalBinding/fixtures.js";
import { fixture as makeRoth, request as makeRothRequest } from "../../education/529/rothTransfer/sourceBinding/fixtures.js";
import { rothOriginalDigest, type RothOriginalPorts } from "../../../../src/simulation/d2/education/529/rothTransfer/sourceBinding/index.js";
import type { DistributionOriginalPorts } from "../../../../src/simulation/d2/education/529/distributionOriginalBinding/types.js";
import { fixture as createKernel, uuid } from "../retirementCash/scenario.js";

export const parent = domainId("person", uuid(282)), child = domainId("person", uuid(283)), household = domainId("household", uuid(284));
export const source = domainId("account", uuid(285)), plan = domainId("account", uuid(286)), bank = domainId("account", uuid(287));
export const roth = domainId("account", uuid(288)), holding = domainId("position", uuid(289));
export const cashBooks = new Map<string, DistributionOriginalPorts>();
export const rothBooks = new Map<string, RothOriginalPorts>();
registerEducationCashOriginals(run => cashBooks.get(run.runId) ?? {});
registerEducationRothOriginals(run => rothBooks.get(run.runId) ?? {});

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
  terms?: Parameters<typeof makeWithdrawal>[3], planIdentity?: { planId: string; providerId: string }) {
  const document = makeWithdrawal("cash", kind, institution, terms);
  const mapping = { household, parent, child, "container-cash": plan, "plan-cash-cash": source, "owned-bank": bank,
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

export function trusteeTransfer() {
  const request = replaceIds(makeRothRequest("physical"), { "hh-physical": household, "parent-physical": parent, "child-physical": child,
    "container-physical": plan, "cash-physical": source, "holding-physical": holding, "roth-physical": roth });
  const document = makeRoth(request);
  document.originals.trustee = { ...document.originals.trustee, payload: { ...document.originals.trustee.payload,
    allocation: [{ lotId: "old-physical", basisId: "old-basis-physical", basis: money("280.00"), earnings: money("70.01") }] } };
  document.originals.law = { ...document.originals.law, payload: { ...document.originals.law.payload, allocation: "signed_eligible_lot_amounts" } };
  const binding = { ...document.binding, originals: { ...document.binding.originals,
    trustee: { ...document.binding.originals.trustee, digest: rothOriginalDigest(document.originals.trustee) },
    law: { ...document.binding.originals.law, digest: rothOriginalDigest(document.originals.law) } } };
  const state = opening("900", "100.05");
  state.contributions = { "regular-physical": { id: "regular-physical", source: "opening", personId: child,
    at: instant("2026-01-05T00:00:00.000Z"), accountId: roth, character: "roth_ira", amount: money("100.02"),
    buckets: [{ identity: `person:${child}:ira_shared:2026`, amount: money("100.02"), annualLimit: money("450.03"), ruleIds: ["ira_annual"] }] } };
  const f = createKernel(1, state, "2026-01");
  return { document, f, selection: { scenarioId: f.context.scenarioId, binding } };
}

export function cashAfterRoth(transfer: ReturnType<typeof trusteeTransfer>, oneCentOff = false) {
  const prior = transfer.selection.binding;
  const { document, selection } = withdrawal("nonqualified_distribution", false,
    { effectiveAt: civilDate("2026-01-20"), gross: money("101.03") }, prior.identity);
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
