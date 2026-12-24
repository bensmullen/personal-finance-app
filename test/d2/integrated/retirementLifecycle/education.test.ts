import { describe, expect, it } from "vitest";
import { domainId } from "../../../../src/identity/index.js";
import { createAuthoritativeState, applyEducationCashAtomically, applyEducationRothAtomically,
  observeAuthoritativeSourceHistory, type AuthoritativeState } from "../../../../src/state/index.js";
import { instant } from "../../../../src/time/index.js";
import { money, Quantity, SHARE } from "../../../../src/values/index.js";
import { registerEducationCashOriginals, createEducationCashParticipant } from "../../../../src/simulation/d2/integration/retirementLifecycle/educationCash.js";
import { registerEducationRothOriginals } from "../../../../src/simulation/d2/integration/retirementLifecycle/educationRoth.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { fixture as makeWithdrawal, replace, allRoles } from "../../education/529/distributionOriginalBinding/fixtures.js";
import { fixture as makeRoth, request as makeRothRequest } from "../../education/529/rothTransfer/sourceBinding/fixtures.js";
import { rothOriginalDigest, type RothOriginalPorts } from "../../../../src/simulation/d2/education/529/rothTransfer/sourceBinding/index.js";
import type { DistributionOriginalPorts } from "../../../../src/simulation/d2/education/529/distributionOriginalBinding/types.js";
import { fixture as createKernel, uuid } from "../retirementCash/scenario.js";

const parent = domainId("person", uuid(282)), child = domainId("person", uuid(283)), household = domainId("household", uuid(284));
const source = domainId("account", uuid(285)), plan = domainId("account", uuid(286)), bank = domainId("account", uuid(287));
const roth = domainId("account", uuid(288)), holding = domainId("position", uuid(289));
const cashBooks = new Map<string, DistributionOriginalPorts>();
const rothBooks = new Map<string, RothOriginalPorts>();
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

function withdrawal(kind: "qualified_distribution" | "nonqualified_distribution") {
  const document = makeWithdrawal("cash", kind);
  for (const role of allRoles) {
    if (!document.binding.originals[role]) continue;
    replace(document, role, original => replaceIds(original, { household, parent, child, "container-cash": plan,
      "plan-cash-cash": source, "owned-bank": bank }));
  }
  const { event: { gross: _gross, ...event }, originals } = document.binding;
  const state = opening("3000", "7000"), f = createKernel(1, state, "2026-01");
  return { document, f, selection: { scenarioId: f.context.scenarioId, identity: document.originals.plan.identity, event, originals } };
}

function trusteeTransfer() {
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

describe("Independently sourced 529 physical lifecycle", () => {
  it.each([{ kind: "qualified_distribution", taxable: "0" }, { kind: "nonqualified_distribution", taxable: "400.01" }] as const)(
    "commits literal basis and cash for $kind in optimized and reference execution", ({ kind, taxable }) => {
      const { document, f, selection } = withdrawal(kind);
      cashBooks.set(f.context.runId, document.ports);
      try {
        const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createEducationCashParticipant(selection)] });
        const actual = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
        const frozen = reference({ compiled: kernel.executable, runContext: f.context });
        expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
        expect(actual.state).toEqual(frozen.state);
        expect(actual.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
        expect(actual.state.accounts[source]!.cash).toEqual(money("1999.97"));
        expect(actual.state.accounts[bank]!.cash).toEqual(money("1050.04"));
        expect(actual.state.positions[holding]!.carryingValue).toEqual(money("7000"));
        expect(actual.periods[0]!.statements.income).toEqual(money("0"));
        expect(actual.periods[0]!.statements.expenses).toEqual(money("0"));
        expect(Object.values(actual.state.d2PostedTransactions ?? {})).toMatchObject([{ registration: { kind: "education_529_cash",
          education: { gross: money("1000.03"), basisRecovered: money("600.02"), federalTaxableEarnings: money(taxable) } } }]);
        expect(canonicalSerialize(createAuthoritativeState(actual.state))).toBe(canonicalSerialize(actual.state));
        expect(canonicalSerialize(actual.state)).not.toContain("RAW_ORIGINAL_MARKER");
        cashBooks.delete(f.context.runId);
        expect(() => observeAuthoritativeSourceHistory(actual.state, f.context)).toThrow();
      } finally { cashBooks.delete(f.context.runId); }
    });

  it("preserves its entire opening across a one-cent BANK mismatch and never reuses a committed claim", () => {
    const { document, f, selection } = withdrawal("qualified_distribution");
    cashBooks.set(f.context.runId, document.ports);
    try {
      const stale = createAuthoritativeState(f.state);
      stale.accounts[bank]!.cash = money("50.02");
      const original = canonicalSerialize(stale);
      expect(() => applyEducationCashAtomically(stale, selection, f.context)).toThrow(/cash frontier/);
      expect(canonicalSerialize(stale)).toBe(original);
      const committed = createAuthoritativeState(f.state);
      applyEducationCashAtomically(committed, selection, f.context);
      const prefix = canonicalSerialize(committed);
      expect(() => applyEducationCashAtomically(committed, selection, f.context)).toThrow();
      expect(canonicalSerialize(committed)).toBe(prefix);
    } finally { cashBooks.delete(f.context.runId); }
  });

  it("credits the beneficiary Roth and records ordinary IRA room only with a signed eligible-lot transfer", () => {
    const { document, f, selection } = trusteeTransfer();
    rothBooks.set(f.context.runId, document.ports);
    try {
      const committed = createAuthoritativeState(f.state);
      const tx = applyEducationRothAtomically(committed, selection, f.context);
      expect(tx.type).toBe("education_529_roth_trustee_transfer");
      expect(committed.accounts[source]!.cash).toEqual(money("549.99"));
      expect(committed.accounts[roth]!.cash).toEqual(money("450.03"));
      expect(committed.accounts[bank]!.cash).toEqual(money("50.01"));
      expect(committed.contributions?.["transfer-physical"]).toMatchObject({ personId: child, amount: money("350.01"),
        buckets: [{ identity: `person:${child}:ira_shared:2026`, amount: money("350.01"), usedBefore: money("100.02") },
          { identity: `person:${child}:ira_compensation:2026`, amount: money("350.01"), remainingBefore: money("350.01") }] });
      expect(committed.d2PostedTransactions?.[tx.id]?.registration).toMatchObject({ kind: "education_529_roth",
        education: { basisRecovered: money("280"), gross: money("350.01") } });
      expect(canonicalSerialize(createAuthoritativeState(committed))).toBe(canonicalSerialize(committed));
      const stale = createAuthoritativeState(f.state);
      delete stale.contributions!["regular-physical"];
      const empty = canonicalSerialize(stale);
      expect(() => applyEducationRothAtomically(stale, selection, f.context)).toThrow(/person\/year IRA usage/);
      expect(canonicalSerialize(stale)).toBe(empty);
      const { compensation: _compensation, ...withoutCompensation } = document.ports;
      rothBooks.set(f.context.runId, withoutCompensation);
      expect(() => applyEducationRothAtomically(createAuthoritativeState(f.state), selection, f.context)).toThrow(/INDEPENDENT_CAPACITY_REQUIRED/);
      expect(() => observeAuthoritativeSourceHistory(committed, f.context)).toThrow(/INDEPENDENT_CAPACITY_REQUIRED/);
    } finally { rothBooks.delete(f.context.runId); }
  });
});
