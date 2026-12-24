import { describe, expect, it } from "vitest";
import { domainId } from "../../../../src/identity/index.js";
import { applyWorkplaceCashAtomically, createAuthoritativeState, observeAuthoritativeSourceHistory, taxBalanceIds } from "../../../../src/state/index.js";
import { instant } from "../../../../src/time/index.js";
import { money, Quantity, SHARE } from "../../../../src/values/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { createWorkplaceCashParticipant, registerWorkplaceCashOriginals } from "../../../../src/simulation/d2/integration/retirementLifecycle/workplaceCash.js";
import type { WorkplaceCashSelection } from "../../../../src/simulation/d2/integration/retirementLifecycle/workplaceSelection.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import type { OriginalProvider } from "../../../../src/simulation/d2/retirement/plans/originalBinding/types.js";
import { five, scenario, type Route } from "../../retirement/plans/originalBinding/fixtures.js";
import { fixture, ids, uuid } from "../retirementCash/scenario.js";
import { employerWage, type EmployerWageSourceMode } from "../../../fixtures/employerWage.js";

const books = new Map<string, readonly OriginalProvider[]>();
registerWorkplaceCashOriginals(run => books.get(run.runId) ?? []);
const accountId = domainId("account", uuid(301));

function publishedEmployer(family: Route["family"], signed = true) {
  const source = scenario([{ family, payer: "employer", person: ids.person }]);
  source.edit("plan", o => ({ ...o, householdId: ids.household, payload: { members: o.payload.members.map(m => ({ ...m, destinationAccountId: accountId })) } }));
  source.edit("funding", o => ({ ...o, householdId: ids.household, payload: { authorizations: o.payload.authorizations.map(a => ({
    ...a, destinationAccountId: accountId, ...(signed ? { employerCashSettlement: { deposited: money("1.01"),
      destinationCashBefore: money("150.27"), settledAt: a.effectiveAt } } : {}),
  })) } }));
  source.edit("legal", o => ({ ...o, householdId: ids.household, payload: { ...o.payload,
    permissions: o.payload.permissions.map(p => ({ ...p, destinationAccountId: accountId })) } }));
  source.edit("history", o => ({ ...o, householdId: ids.household }));
  const state = createAuthoritativeState({ accounts: {
    [accountId]: { id: accountId, ownerId: ids.person, kind: "retirement", cash: money("150.27") },
    [ids.bank]: { id: ids.bank, ownerId: ids.person, kind: "checking", cash: money("19.82") },
  } });
  const f = fixture(1, state, "2026-02"), funding = source.originals.find(o => o.role === "funding")!;
  const event = funding.payload.authorizations[0]!;
  return { source, f, selection: { scenarioId: f.context.scenarioId, householdId: ids.household, personId: ids.person,
    destinationAccountId: accountId, family, effectiveAt: event.effectiveAt, operationId: event.operationId, pins: source.request().pins } };
}

describe("Workplace original employer cash and annual capacity", () => {
  it.each(five.map(route => route.family))("commits exact %s employer cash without using household funding", family => {
    const { source, f, selection } = publishedEmployer(family);
    books.set(f.context.runId, source.providers);
    try {
      const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createWorkplaceCashParticipant(selection)] });
      const actual = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
      const frozen = reference({ compiled: kernel.executable, runContext: f.context });
      expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
      expect(actual.state).toEqual(frozen.state);
      expect(actual.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
      expect(actual.state.accounts[accountId]!.cash).toEqual(money("151.28"));
      expect(actual.state.accounts[ids.bank]!.cash).toEqual(money("19.82"));
      expect(actual.state.contributions?.[selection.operationId]).toMatchObject({ amount: money("1.01"), character: "workplace_original_employer_pretax" });
      const buckets = actual.state.contributions?.[selection.operationId]?.buckets ?? [];
      expect(buckets.length).toBeGreaterThan(1);
      for (const bucket of buckets) expect(bucket).toMatchObject({ amount: money("1.01"), usedBefore: money("0"), annualLimit: money("1000") });
      expect(canonicalSerialize(createAuthoritativeState(actual.state))).toBe(canonicalSerialize(actual.state));
      books.delete(f.context.runId);
      expect(() => observeAuthoritativeSourceHistory(actual.state, f.context)).toThrow(/originals/);
    } finally { books.delete(f.context.runId); }
  });

  it("rejects an unconfirmed deposit and preserves capacity after one cent of destination drift", () => {
    const unsigned = publishedEmployer("403b", false);
    books.set(unsigned.f.context.runId, unsigned.source.providers);
    try {
      const held = createAuthoritativeState(unsigned.f.state), before = canonicalSerialize(held);
      expect(() => applyWorkplaceCashAtomically(held, unsigned.selection, unsigned.f.context)).toThrow(/signed settled cash/);
      expect(canonicalSerialize(held)).toBe(before);
      const signed = publishedEmployer("403b");
      books.set(signed.f.context.runId, signed.source.providers);
      held.accounts[accountId]!.cash = money("150.28");
      const stale = canonicalSerialize(held);
      expect(() => applyWorkplaceCashAtomically(held, signed.selection, signed.f.context)).toThrow(/exact owned destination/);
      expect(canonicalSerialize(held)).toBe(stale);
    } finally { books.delete(unsigned.f.context.runId); }
  });

  it.each([false, true])("commits the signed 403(b) paycheck and federal credit with after-tax election %s", afterTax => {
    const family = "403b", source = scenario([{ family, payer: "employee", person: ids.person }]);
    const account = domainId("account", uuid(302)), position = domainId("position", uuid(303)), priorAccount = domainId("account", uuid(304));
    const incomeId = domainId("income", uuid(305));
    const state = createAuthoritativeState({ accounts: {
      [account]: { id: account, ownerId: ids.person, kind: "retirement", cash: money("150.27") },
      [priorAccount]: { id: priorAccount, ownerId: ids.person, kind: "retirement", cash: money("17.25") },
      [ids.bank]: { id: ids.bank, ownerId: ids.person, kind: "checking", cash: money("19.82") },
    }, positions: { [position]: { id: position, accountId: account, quantity: Quantity.parse("0", SHARE), carryingValue: money("0"), price: money("100") } },
    contributions: { [`prior-401k:${ids.person}`]: { id: `prior-401k:${ids.person}`, at: instant("2026-01-15T00:00:00.000Z"),
      personId: ids.person, accountId: priorAccount, character: "traditional_401k", amount: money("17.25"), source: "opening",
      buckets: [{ identity: `person:${ids.person}:401k_elective:2026`, amount: money("17.25"), annualLimit: money("1000"), ruleIds: ["synthetic-401k"] }] } },
    });
    const f = fixture(1, state, "2026-02"), employerId = "sponsor-0", firstPayday = "2026-02-15";
    const paycheck = employerWage(f.context, { householdId: ids.household, personId: ids.person, bankAccountId: ids.bank,
      bankOwner: "person", employerId, incomeId, firstPayday, gross: "500.05", employeeDeductions: [{ positionId: position, amount: "1.01" }],
      withholding: { id: "synthetic-federal-remittance", version: "payroll-withholding/v1", incomeId, ownerId: ids.person, employerId,
        depositAccountId: ids.bank, jurisdiction: "US:FEDERAL", start: instant(`${firstPayday}T00:00:00.000Z`),
        provenance: "synthetic employer archive", userConfirmed: true, calculation: { kind: "fixed", amount: money("19.81") } },
    });
    const wage = paycheck.income.householdWageSource!;
    const bucket = afterTax ? { taxBucket: "non_roth_after_tax", contributionType: "employee_after_tax" } as const
      : { taxBucket: "pretax", contributionType: "ordinary_deferral" } as const;
    source.edit("plan", o => ({ ...o, householdId: ids.household, payload: { members: o.payload.members.map(m => ({ ...m, destinationAccountId: account,
      permissions: m.permissions.map(p => ({ ...p, ...bucket })),
    })) } }));
    source.edit("funding", o => ({ ...o, householdId: ids.household, payload: { authorizations: o.payload.authorizations.map(a => ({ ...a,
      ...bucket, destinationAccountId: account, employeePayrollSettlement: { wageSourceId: wage.original.sourceId, wageRevisionId: wage.original.revisionId,
        bankCashBefore: money("19.82"), destinationCashBefore: money("150.27"), positionId: position, withholding: money("19.81") },
    })) } }));
    source.edit("legal", o => ({ ...o, householdId: ids.household, payload: { ...o.payload,
      permissions: o.payload.permissions.map(p => ({ ...p, destinationAccountId: account, permission: { ...p.permission, ...bucket },
        capacities: afterTax ? p.capacities.filter(scope => scope.limitScope.kind !== "aggregate_deferral") : p.capacities,
      })) } }));
    source.edit("history", o => ({ ...o, householdId: ids.household }));
    const [funding] = source.originals.filter(o => o.role === "funding"), event = funding!.payload.authorizations[0]!;
    const selection: WorkplaceCashSelection = { scenarioId: f.context.scenarioId, householdId: ids.household, personId: ids.person, destinationAccountId: account,
      family, effectiveAt: event.effectiveAt, operationId: event.operationId, pins: source.request().pins,
      payroll: { incomeId, bankAccountId: ids.bank, bank: wage.bank, original: wage.original } };
    books.set(f.context.runId, source.providers);
    try {
      const candidate = createAuthoritativeState(state);
      const tx = applyWorkplaceCashAtomically(candidate, selection, f.context);
      expect(tx.type).toBe("payroll_income");
      expect(candidate.accounts[ids.bank]!.cash).toEqual(money("499.05"));
      expect(candidate.accounts[account]!.cash).toEqual(money("150.27"));
      expect(candidate.positions[position]!.carryingValue).toEqual(money("1.01"));
      expect(candidate.positions[taxBalanceIds("US:FEDERAL", "2026").creditPositionId]!.carryingValue).toEqual(money("19.81"));
      const usage = candidate.contributions?.[event.operationId];
      const elective = usage?.buckets.find(scope => scope.identity === `person:${ids.person}:401k_elective:2026`);
      if (afterTax) {
        expect(usage).toMatchObject({ character: "workplace_original_employee_non_roth_after_tax", amount: money("1.01") });
        expect(elective).toBeUndefined();
        expect(usage?.buckets.find(scope => scope.identity === `person:${ids.person}:401k_additions:${employerId}:2026`))
          .toMatchObject({ amount: money("1.01"), usedBefore: money("0"), remainingBefore: money("1000") });
      } else expect(elective).toMatchObject({ amount: money("1.01"), usedBefore: money("17.25"), remainingBefore: money("982.75") });
      expect(canonicalSerialize(createAuthoritativeState(candidate))).toBe(canonicalSerialize(candidate));
      const invalidModes: readonly EmployerWageSourceMode[] = ["missing", "withdrawn", "changed", "duplicate", "late", "bank_owner", "bank_other_person", "bank_permission"];
      for (const mode of invalidModes) {
        paycheck.source.mode = mode;
        expect(() => observeAuthoritativeSourceHistory(candidate, f.context), mode).toThrow();
        const failed = createAuthoritativeState(state), before = canonicalSerialize(failed);
        expect(() => applyWorkplaceCashAtomically(failed, selection, f.context), mode).toThrow();
        expect(canonicalSerialize(failed), mode).toBe(before);
      }
      paycheck.source.mode = "available";
      let historyReads = 0;
      books.set(f.context.runId, source.providers.map(port => port.role !== "history" ? port : { ...port,
        readOriginals: query => ++historyReads > 2 ? undefined : port.readOriginals(query),
      }));
      const revokedDuringCommit = createAuthoritativeState(state), prefix = canonicalSerialize(revokedDuringCommit);
      expect(() => applyWorkplaceCashAtomically(revokedDuringCommit, selection, f.context)).toThrow(/independently authenticated/);
      expect(historyReads).toBeGreaterThan(2);
      expect(canonicalSerialize(revokedDuringCommit)).toBe(prefix);
    } finally { books.delete(f.context.runId); }
  });
});
