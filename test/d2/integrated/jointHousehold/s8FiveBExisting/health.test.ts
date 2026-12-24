import { expect, it } from "vitest";
import { accountingTransactionId, assertBalanced } from "../../../../../src/accounting/index.js";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { householdEvidenceProof } from "../../../../../src/application/mortgageChartData.js";
import { depositOperationId, originalOperationId } from "../../../../../src/simulation/d2/integration/fsaCash/source.js";
import { authoritativeFsaRestrictedPlan } from "../../../../../src/state/index.js";
import { replayHouseholdForecastWindow, runCompiledHouseholdProjection, runHouseholdForecastSummary } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { money } from "../../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import { healthCase } from "./health.js";
import { at, family } from "./household.js";

it("commits a restricted employer grant, medical expense and partial reimbursement beside an actual pension", () => {
  const f = healthCase("elected");
  const compiled = f.select();
  if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
  const { kernel, executable } = compiled.value;
  const input = { compiled: executable, runContext: f.runContext };
  const actual = runCompiledHouseholdProjection(input), frozen = reference(input);
  const summary = runHouseholdForecastSummary({ kernel, overlay: executable, runContext: f.runContext });
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(actual.stoppedAt).toBeUndefined();
  expect(actual.status).toBe("incomplete");
  expect(actual.diagnostics.map(row => row.code)).toContain("FSA_PAYROLL_TAX_INCOMPLETE");
  expect(actual.outputCapabilities).toMatchObject({
    fsaCashSettlement: { dependency: "tax_independent", status: "incomplete" },
    fsaPayrollTax: { dependency: "tax_affected", status: "incomplete" },
    cash: { dependency: "tax_affected", status: "incomplete" },
    netWorth: { dependency: "tax_affected", status: "incomplete" },
  });
  const cashTaxGaps = actual.outputCapabilities?.cash?.diagnostics;
  for (const jurisdiction of ["US:FEDERAL", "US:NY", "US:NY:NYC"]) {
    expect(cashTaxGaps).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PFA-TAX-009", jurisdiction })]));
  }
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
  expect(medical).toMatchObject({ id: originalOperationId(f.health.published), date: "2026-01-10T12:00:00.000Z" });
  expect(medical?.legs).toMatchObject([
    { type: "expense", posting: "debit", amount: money("83.28") },
    { type: "cash", posting: "credit", accountId: family.checking, amount: money("83.28") },
  ]);
  expect(reimbursement).toMatchObject({ id: depositOperationId(f.health.published), date: "2026-02-03T12:00:00.000Z" });
  expect(reimbursement?.legs).toMatchObject([
    { type: "cash", posting: "debit", accountId: family.checking, amount: money("70.19") },
    { type: "expense", posting: "credit", amount: money("70.19") },
  ]);
  const { published } = f.health;
  expect(Object.values(actual.state.d2SettlementReceipts ?? {}).filter(row => row.kind === "fsa_paid_reimbursement"))
    .toMatchObject([{ operationId: depositOperationId(published), bankAccountId: family.checking,
      effectiveAt: "2026-02-03T12:00:00.000Z", eligibleExpense: money("83.28"), entitlementConsumed: money("70.19"),
      source: { sourceId: published.sourceId, memberId: family.worker, payeeId: published.original.payeeId,
        medicalReceiptId: published.original.medicalReceiptId, expensePaymentId: published.original.expensePaymentId } }]);

  const worker = executeForecastWorkerRequest(f.message, { now: () => 0 });
  if (worker.outcome !== "result" || !("points" in worker.result)) throw new Error(JSON.stringify(worker));
  expect(worker.result).toMatchObject({ requiresHealthSourceObservation: true, requiresBenefitSourceObservation: true });
  expect(worker.result.status).toBe("incomplete");
  expect(worker.result.reachedThrough).toBe(f.runContext.simulationEnd);
  expect(worker.result.points[1]?.outputCapabilities?.fsaPayrollTax?.status).toBe("incomplete");
  expect(worker.result.points.map(p => p.cash.amount)).toEqual(["1082.28", "1854.78"]);
  const basis = JSON.parse(JSON.stringify(householdEvidenceProof(worker.result.points)));
  const cold = restoreHouseholdForecastEvidence(basis, f.model);
  const january = replayHouseholdForecastWindow(cold, f.periods[0]!);
  expect(january.state.accounts[family.checking]?.cash).toEqual(money("1040.22"));
  expect(authoritativeFsaRestrictedPlan(january.state, f.health.scope)?.balance).toMatchObject({
    currentRemaining: money("298.57"), employerFunded: money("23.07"), employeeFunded: money("0"),
  });
  expect(canonicalSerialize(january.periods[0]?.transactions)).toBe(canonicalSerialize(actual.periods[0]?.transactions));
  expect(canonicalSerialize(replayHouseholdForecastWindow(cold, f.periods[1]!).state)).toBe(canonicalSerialize(actual.state));
  f.health.control.clinicWithdrawn = true;
  try { expect(() => restoreHouseholdForecastEvidence(basis, f.model)).toThrow(); }
  finally { f.health.control.clinicWithdrawn = false; }
}, 30_000);

it("rejects the grant history published one day before as-of and retains only January", () => {
  const f = healthCase("premature_grant");
  const { published } = f.health;
  const grant = published.provenance.find(row => row.evidence.ruleFamily === "health_fsa_payroll");
  expect(grant).toMatchObject({ evidence: { asOf: "2025-12-01" },
    publishedAt: at("2025-11-30"), knownAt: at("2025-11-30") });
  const selected = f.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const input = { compiled: selected.value.executable, runContext: f.runContext };
  const output = runCompiledHouseholdProjection(input);
  expect(output.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({
    code: "source_not_qualified", message: expect.stringContaining("Evidence predates its source as-of"),
  })]));
  expect(output).toMatchObject({ status: "incomplete", reachedThrough: at("2026-02-01"), stoppedAt: at("2026-02-01") });
  expect(output.periods.map(period => period.cash)).toEqual([money("1082.28")]);
  expect(output.state.accounts[family.checking]?.cash).toEqual(money("1040.22"));
  expect(output.state.accounts[family.personal]?.cash).toEqual(money("42.06"));
  expect(authoritativeFsaRestrictedPlan(output.state, f.health.scope)?.balance).toMatchObject({
    currentRemaining: money("298.57"), employerFunded: money("23.07"), employeeFunded: money("0"),
  });
  const medicalId = accountingTransactionId(originalOperationId(published));
  const reimbursementId = accountingTransactionId(depositOperationId(published));
  expect(output.state.d2PostedTransactions?.[medicalId]?.transaction).toMatchObject({
    id: medicalId, type: "fsa_medical_expense_payment", date: "2026-01-10T12:00:00.000Z",
  });
  expect(output.state.d2PostedTransactions?.[reimbursementId]).toBeUndefined();
  expect(Object.values(output.state.d2SettlementReceipts ?? {}).filter(row => row.kind === "fsa_paid_reimbursement")).toEqual([]);
  expect(canonicalSerialize(reference(input).state)).toBe(canonicalSerialize(output.state));

  const worker = executeForecastWorkerRequest(f.message, { now: () => 0 });
  if (worker.outcome !== "result" || !("points" in worker.result))
    throw new Error(JSON.stringify(worker));
  expect(worker.result).toMatchObject({ status: "incomplete", reachedThrough: at("2026-02-01"), stoppedAt: at("2026-02-01") });
  expect(worker.result.points.map(point => [point.periodStart, point.cash.amount])).toEqual([[at("2026-01-01"), "1082.28"]]);
});

it("keeps the literal unused entitlement through the forfeiture close without a BANK withdrawal", () => {
  const f = healthCase("elected", 16);
  const selected = f.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const summary = runHouseholdForecastSummary({ kernel: selected.value.kernel, runContext: f.runContext });
  expect(summary.reachedThrough, canonicalSerialize(summary.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(summary.stoppedAt).toBeUndefined();
  expect(summary.outputCapabilities?.fsaCashSettlement).toMatchObject({ dependency: "tax_independent", status: "complete" });
  expect(summary.outputCapabilities?.fsaPayrollTax?.status).toBe("incomplete");
  expect(summary.outputCapabilities?.cash).toMatchObject({ dependency: "tax_affected", status: "incomplete" });
  expect(summary.state.accounts[family.checking]?.cash).toEqual(money("11658.15"));
  expect(authoritativeFsaRestrictedPlan(summary.state, f.health.scope)?.balance.currentRemaining).toEqual(money("0"));
  expect(Object.values(summary.state.fsaRestrictedEvents ?? {}).find(row => row.effect.kind === "close"))
    .toMatchObject({ effect: { kind: "close", forfeiture: money("228.38"), transfer: null } });
}, 30_000);

it("requires positive independent election coverage and accepts a complete two-member no-election inventory", () => {
  const f = healthCase("no_election");
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = f.runContext;
  expect(f.health.inventory).toMatchObject({
    status: "complete", sources: [], stateEvents: [],
    scope: { householdId: family.household, memberIds: [family.worker, family.retiree].sort(),
      run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } },
    memberSelections: [
      { personId: family.worker, status: "no_election" },
      { personId: family.retiree, status: "no_election" },
    ],
  });
  const selected = f.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const input = { compiled: selected.value.executable, runContext: f.runContext };
  const actual = runCompiledHouseholdProjection(input);
  expect(actual.reachedThrough).toBe(f.runContext.simulationEnd);
  expect(actual.state.accounts[family.checking]?.cash).toEqual(money("1825.81"));
  expect(actual.state.fsaRestrictedEvents).toBeUndefined();
  expect(authoritativeFsaRestrictedPlan(actual.state, f.health.scope)).toBeUndefined();
  expect(Object.values(actual.state.d2SettlementReceipts ?? {}).filter(row => row.kind === "fsa_paid_reimbursement"))
    .toEqual([]);
  expect(canonicalSerialize(reference(input).state)).toBe(canonicalSerialize(actual.state));
  const worker = executeForecastWorkerRequest(f.message, { now: () => 0 });
  if (worker.outcome !== "result" || !("points" in worker.result)) throw new Error(JSON.stringify(worker));
  expect(worker.result).toMatchObject({ requiresHealthSourceObservation: true, reachedThrough: simulationEnd });
  const basis = JSON.parse(JSON.stringify(householdEvidenceProof(worker.result.points)));
  const cold = restoreHouseholdForecastEvidence(basis, f.model);
  const warm = restoreHouseholdForecastEvidence(basis, f.model);
  expect(warm).toBe(cold);
  expect(cold.runMetadata).toMatchObject({ runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd });
  for (const admitted of [cold, warm]) {
    const replay = replayHouseholdForecastWindow(admitted, f.periods[1]!);
    expect(canonicalSerialize(replay.state)).toBe(canonicalSerialize(actual.state));
    expect(canonicalSerialize(replay.periods[0]!.transactions)).toBe(canonicalSerialize(actual.periods[1]!.transactions));
  }
  f.health.control.inventoryWithdrawn = true;
  try {
    expect(() => restoreHouseholdForecastEvidence(basis, f.model)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(JSON.parse(JSON.stringify(basis)), f.model)).toThrow();
    expect(() => replayHouseholdForecastWindow(warm, f.periods[1]!)).toThrow();
    expect(f.select().status).not.toBe("compiled");
  } finally {
    f.health.control.inventoryWithdrawn = false;
  }
}, 30_000);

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
