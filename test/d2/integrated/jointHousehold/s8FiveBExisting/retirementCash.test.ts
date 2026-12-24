import { expect, it } from "vitest";
import { domainId } from "../../../../../src/identity/index.js";
import { attachRetirementCash } from "../../../../../src/simulation/d2/integration/retirementCash/index.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { createAuthoritativeState } from "../../../../../src/state/index.js";
import { money } from "../../../../../src/values/index.js";
import { uuid } from "../../medicareBank/scenario.js";
import { fixture as documentaryFixture, input as originalInput, ids as originalIds } from "../../retirementCash/scenario.js";
import { family } from "./household.js";
import { scenario } from "./scenario.js";

it("limits the opt-in IRA CASH writer to optimized execution pending A4 reference and application admission", () => {
  const f = scenario("ira-cash-only", uuid(8990), { treasury: false, ssa: false });
  const { kernel: base, executable } = f.compile();
  const ira = domainId("account", uuid(8991));
  const raw = originalInput(documentaryFixture(1, undefined, "2026-01"), "cedar-ira-transfer", family.retiree, ira, family.personal);
  const scope = (value: unknown): unknown => {
    if (typeof value === "string") return value.replaceAll(originalIds.household, family.household);
    if (Array.isArray(value)) return value.map(scope);
    if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, scope(child)]));
    return value;
  };
  const selected = scope(raw) as typeof raw;
  const withdrawal = selected.withdrawals.requests[0]!;
  const amount = money("131.27");
  const opening = executable.reconciledOpeningState;
  const state = createAuthoritativeState({ ...opening, accounts: { ...opening.accounts,
    [ira]: { id: ira, kind: "retirement", ownerId: family.retiree, cash: money("1000") } },
  });
  const attached = attachRetirementCash(applyHouseholdExecutionOverlay(base, { reconciledOpeningState: state }, f.runContext), {
    ...selected, withdrawals: { ...selected.withdrawals, requests: [{ ...withdrawal, grossAmount: amount,
      authorization: { ...withdrawal.authorization!, grossAmount: amount } }] },
    confirmations: selected.confirmations.map(confirmation =>
      ({ ...confirmation, runId: f.runContext.runId, bankCashBefore: money("42.06") })),
  });
  const { kernel } = attached;
  const detail = runHouseholdKernel({ kernel, runContext: f.runContext, resultTier: "detail" });
  const independent = reference({ compiled: kernel.executable, runContext: f.runContext });
  expect(detail.reachedThrough, canonicalSerialize(detail.diagnostics)).toBe(f.runContext.simulationEnd);
  // The non-mixed reference dispatch excludes the opt-in retirement callback.
  // Compare its entire committed state with the executable without that
  // attachment so this readiness test cannot hide a partial transfer.
  expect(base.executable.participants?.some(p => p.portableCodec === "d2-retirement-cash/v1")).toBe(false);
  expect(kernel.executable.participants).toContainEqual(expect.objectContaining({ portableCodec: "d2-retirement-cash/v1" }));
  const unselected = reference({ compiled: { ...base.executable, reconciledOpeningState: state }, runContext: f.runContext });
  expect(independent.reachedThrough).toBe(f.runContext.simulationEnd);
  expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(unselected.state));
  expect(independent.state.accounts[ira]?.cash).toEqual(money("1000"));
  expect(independent.state.accounts[family.personal]?.cash).toEqual(money("42.06"));
  expect(independent.periods.flatMap(period => period.transactions).map(tx => tx.id)).not.toContain(withdrawal.operationId);
  expect(independent.state.identities.postedTransactionIds).not.toContain(withdrawal.operationId);
  expect(independent.state.retirementDistributionAllocations).toBeUndefined();
  expect(independent.outputCapabilities?.retirementCashTransfer).toBeUndefined();
  expect(detail.state.accounts[ira]?.cash).toEqual(money("868.73"));
  expect(detail.state.accounts[family.personal]?.cash).toEqual(money("173.33"));
  expect(detail.state.accounts[family.checking]?.cash).toEqual(money("1123.50"));
  expect(detail.periods[0]!.netWorth).toEqual(money("2202.72"));
  expect(detail.periods[0]!.statements.income).toEqual(money("739.47"));
  expect(detail.state.identities.postedTransactionIds.filter(id => id === withdrawal.operationId)).toHaveLength(1);
  const tx = detail.periods[0]!.transactions.find(t => t.id === withdrawal.operationId);
  expect(tx?.legs.filter(leg => leg.type === "cash").map(leg => [leg.type, leg.posting, leg.accountId, leg.amount.amount.toString()])).toEqual([
    ["cash", "debit", family.personal, "131.27"], ["cash", "credit", ira, "131.27"],
  ]);
  expect(detail.outputCapabilities).toMatchObject({ retirementCashTransfer: { status: "complete" },
    retirementTax: { status: "incomplete" }, rmdSatisfaction: { status: "incomplete" } });
}, 30_000);
