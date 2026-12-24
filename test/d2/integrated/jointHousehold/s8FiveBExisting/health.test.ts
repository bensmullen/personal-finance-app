import { expect, it } from "vitest";
import { assertBalanced } from "../../../../../src/accounting/index.js";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { householdEvidenceProof } from "../../../../../src/application/mortgageChartData.js";
import { authoritativeFsaRestrictedPlan } from "../../../../../src/state/index.js";
import { replayHouseholdForecastWindow, runCompiledHouseholdProjection, runHouseholdForecastSummary } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { money } from "../../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import { healthCase } from "./health.js";
import { family } from "./household.js";

it("commits a restricted employer grant, medical expense and partial reimbursement beside an actual pension", () => {
  const f = healthCase("elected");
  const compiled = f.select();
  if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
  const { kernel, executable } = compiled.value;
  const input = { compiled: executable, runContext: f.runContext };
  const actual = runCompiledHouseholdProjection(input), frozen = reference(input);
  const summary = runHouseholdForecastSummary({ kernel, overlay: executable, runContext: f.runContext });
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(actual.status).toBe("incomplete");
  expect(actual.diagnostics.map(row => row.code)).toContain("FSA_PAYROLL_TAX_INCOMPLETE");
  expect(actual.outputCapabilities).toMatchObject({
    fsaCashSettlement: { dependency: "tax_independent", status: "incomplete" },
    fsaPayrollTax: { dependency: "tax_affected", status: "incomplete" },
  });
  expect(actual.diagnostics.map(row => row.code)).toContain("entitlement_installment_port_required");
  expect(actual.periods.map(p => p.cash)).toEqual([money("1082.28"), money("1854.78")]);
  expect(canonicalSerialize(frozen.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(frozen.periods.map(p => p.transactions))).toBe(canonicalSerialize(actual.periods.map(p => p.transactions)));
  expect(actual.state.accounts[family.checking]?.cash).toEqual(money("1812.72"));
  expect(actual.state.accounts[family.personal]?.cash).toEqual(money("42.06"));
  expect(authoritativeFsaRestrictedPlan(actual.state, f.health.scope)?.balance).toMatchObject({
    currentRemaining: money("228.38"), employerFunded: money("23.07"), employeeFunded: money("0"),
  });
  const journal = actual.periods.flatMap(p => p.transactions);
  for (const tx of journal) assertBalanced(tx);
  const medical = journal.find(tx => tx.type === "fsa_medical_expense_payment");
  const reimbursement = journal.find(tx => tx.type === "fsa_expense_reimbursement");
  expect(medical?.legs.filter(leg => leg.type === "expense").map(leg => leg.amount)).toEqual([money("83.28")]);
  expect(reimbursement?.legs).toMatchObject([
    { type: "cash", posting: "debit", accountId: family.checking, amount: money("70.19") },
    { type: "expense", posting: "credit", amount: money("70.19") },
  ]);
  expect(Object.values(actual.state.d2SettlementReceipts ?? {}).filter(row => row.kind === "fsa_paid_reimbursement")).toHaveLength(1);

  const worker = executeForecastWorkerRequest(f.message, { now: () => 0 });
  if (worker.outcome !== "result" || !("points" in worker.result)) throw new Error(JSON.stringify(worker));
  expect(worker.result).toMatchObject({ requiresHealthSourceObservation: true, requiresBenefitSourceObservation: true });
  expect(worker.result.status).toBe("incomplete");
  expect(worker.result.reachedThrough).toBe(f.runContext.simulationEnd);
  expect(worker.result.points[1]?.outputCapabilities?.fsaPayrollTax?.status).toBe("incomplete");
  expect(worker.result.points.map(p => p.cash.amount)).toEqual(["1082.28", "1854.78"]);
  const basis = JSON.parse(JSON.stringify(householdEvidenceProof(worker.result.points)));
  const cold = restoreHouseholdForecastEvidence(basis, f.model);
  expect(canonicalSerialize(replayHouseholdForecastWindow(cold, f.periods[1]!).state)).toBe(canonicalSerialize(actual.state));
  f.health.control.clinicWithdrawn = true;
  try { expect(() => restoreHouseholdForecastEvidence(basis, f.model)).toThrow(); }
  finally { f.health.control.clinicWithdrawn = false; }
}, 30_000);

it("keeps the literal unused entitlement through the forfeiture close without a BANK withdrawal", () => {
  const f = healthCase("elected", 16);
  const selected = f.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const summary = runHouseholdForecastSummary({ kernel: selected.value.kernel, runContext: f.runContext });
  expect(summary.reachedThrough, canonicalSerialize(summary.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(summary.outputCapabilities?.fsaPayrollTax?.status).toBe("incomplete");
  expect(summary.state.accounts[family.checking]?.cash).toEqual(money("11658.15"));
  expect(authoritativeFsaRestrictedPlan(summary.state, f.health.scope)?.balance.currentRemaining).toEqual(money("0"));
  expect(Object.values(summary.state.fsaRestrictedEvents ?? {}).find(row => row.effect.kind === "close"))
    .toMatchObject({ effect: { kind: "close", forfeiture: money("228.38"), transfer: null } });
}, 30_000);

it("requires positive independent election coverage and accepts a complete two-member no-election inventory", () => {
  const f = healthCase("no_election");
  const selected = f.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const actual = runCompiledHouseholdProjection({ compiled: selected.value.executable, runContext: f.runContext });
  expect(actual.reachedThrough).toBe(f.runContext.simulationEnd);
  expect(actual.state.accounts[family.checking]?.cash).toEqual(money("1825.81"));
  expect(actual.state.fsaRestrictedEvents).toBeUndefined();
  f.health.control.inventoryWithdrawn = true;
  expect(f.select().status).not.toBe("compiled");
});

it("does not fund FSA or publish a positive medical claim without the plan law", () => {
  const f = healthCase("missing_law");
  const selected = f.select();
  if (selected.status !== "compiled") {
    expect(selected.diagnostics.length).toBeGreaterThan(0);
    return;
  }
  const output = runCompiledHouseholdProjection({ compiled: selected.value.executable, runContext: f.runContext });
  expect(output.status).toBe("incomplete");
  expect(output.periods).toHaveLength(0);
  expect(canonicalSerialize(output.state)).toBe(canonicalSerialize(selected.value.executable.reconciledOpeningState));
  expect(authoritativeFsaRestrictedPlan(output.state, f.health.scope)).toBeUndefined();
});
