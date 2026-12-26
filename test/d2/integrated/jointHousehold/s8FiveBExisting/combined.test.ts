import { expect, it } from "vitest";
import { assertBalanced } from "../../../../../src/accounting/index.js";
import { qualifySelectedFsaRun } from "../../../../../src/application/compiler/healthSources.js";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { boundedEvidencePoints, householdEvidenceProof } from "../../../../../src/application/mortgageChartData.js";
import { authoritativeFsaRestrictedPlan } from "../../../../../src/state/index.js";
import { modeledPayrollKey } from "../../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { replayHouseholdForecastWindow, runCompiledHouseholdProjection, runHouseholdForecastSummary }
  from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize, createRunContext, runId } from "../../../../../src/simulation/run.js";
import { taxBalanceIds } from "../../../../../src/simulation/tax/participant.js";
import { money } from "../../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import { uuid } from "../../medicareBank/scenario.js";
import { debtIds } from "./debt.js";
import { healthCase } from "./health.js";
import { at, family } from "./household.js";
import { fresh } from "./worker.js";

const f = healthCase("elected", 2, "combined", "benefits_debt_treasury");

it("qualifies the original FSA inventory against the exact composed model and run", () => {
  const { runId: identity, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = f.runContext;
  const { model, request } = f.message;
  expect(request).toMatchObject({ runIdentity: identity, asOf: "2026-03-01", dataCutoff: "2026-03-01",
    compiler: { cashFlow: { scenarioId }, investments: { scenarioId }, liabilities: { scenarioId },
      fsaCashSource: f.health.selection } });
  expect(f.health.inventory.scope).toEqual({
    householdId: family.household, memberIds: [family.worker, family.retiree].sort(),
    modelFingerprint: modeledPayrollKey(model), run: { runId: identity, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd },
  });
  expect(qualifySelectedFsaRun(model, request.compiler.fsaCashSource, f.runContext))
    .toEqual({ version: "selected-fsa-run/v1" });
  const unrelated = createRunContext({ ...f.runContext, runId: runId(uuid(8903)) });
  expect(() => qualifySelectedFsaRun(model, request.compiler.fsaCashSource, unrelated))
    .toThrow("Complete independent FSA cash inventory is unavailable for the selected model and run");
});

it("composes selected pension, SSA, debt, Treasury and FSA originals in the same household forecast", () => {
  const selected = f.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const { executable, kernel } = selected.value;
  const input = { compiled: executable, runContext: f.runContext };
  const actual = runCompiledHouseholdProjection(input);
  const frozen = reference(input);
  const summary = runHouseholdForecastSummary({ kernel, overlay: executable, runContext: f.runContext });
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(at("2026-03-01"));
  expect(canonicalSerialize(frozen.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(frozen.periods.map(row => row.transactions))).toBe(canonicalSerialize(actual.periods.map(row => row.transactions)));
  expect(actual.periods.map(row => row.cash)).toEqual([money("2453.18"), money("3102.22")]);
  // BANK + the one $1,056 TIPS holding + unapplied withholding credits,
  // less card, student and HELOC principal. FSA is restricted availability.
  expect(actual.periods.map(row => row.netWorth)).toEqual([money("3229.55"), money("4039.21")]);
  expect(actual.state.accounts[family.checking]?.cash).toEqual(money("1863.86"));
  expect(actual.state.accounts[family.personal]?.cash).toEqual(money("80.06"));
  expect(actual.state.accounts[family.benefitBank]?.cash).toEqual(money("1158.30"));
  expect(actual.state.liabilities[debtIds.card]?.balance).toEqual(money("161.42"));
  expect(actual.state.liabilities[debtIds.student]?.balance).toEqual(money("0"));
  expect(actual.state.liabilities[debtIds.heloc]?.balance).toEqual(money("60.05"));
  expect(actual.state.positions[family.tips]).toMatchObject({ carryingValue: money("1056"), fixedIncome: { basis: money("1056") } });
  expect(actual.state.positions[family.ee]).toMatchObject({ carryingValue: money("0"), fixedIncome: { basis: money("0") } });
  expect(actual.state.positions[taxBalanceIds("US:FEDERAL", "2026").creditPositionId]?.carryingValue).toEqual(money("102.46"));
  expect(authoritativeFsaRestrictedPlan(actual.state, f.health.scope)?.balance).toMatchObject({
    currentRemaining: money("228.38"), employerFunded: money("23.07"), employeeFunded: money("0"),
  });
  const deposits = actual.periods.flatMap(month => month.transactions.flatMap(tx => {
    assertBalanced(tx);
    return tx.legs.flatMap(leg => leg.type === "cash" && leg.posting === "debit"
      ? [[tx.date, leg.accountId, leg.amount.amount.toString()]] : []);
  }));
  expect(deposits).toHaveLength(7);
  expect(deposits).toEqual(expect.arrayContaining([
    [at("2026-01-15"), family.checking, "10.56"],
    [at("2026-01-15"), family.benefitBank, "1158.3"],
    [at("2026-01-19"), family.checking, "702.31"],
    [at("2026-01-23"), family.checking, "243.4"],
    [at("2026-01-29"), family.personal, "60.05"],
    ["2026-02-03T12:00:00.000Z", family.checking, "70.19"],
    [at("2026-02-19"), family.checking, "702.31"],
  ]));
  const journal = actual.periods.flatMap(period => period.transactions);
  const pension = Object.values(actual.state.d2PostedTransactions ?? {}).filter(row => row.transaction.type === "pension_income");
  expect(pension.map(row => [row.transaction.date, row.transaction.legs.find(leg => leg.type === "income")?.amount]))
    .toEqual([[at("2026-01-19"), money("739.47")], [at("2026-02-19"), money("739.47")]]);
  for (const [index, day] of ["2026-01-19", "2026-02-19"].entries()) {
    expect(pension[index]?.registration).toMatchObject({ personId: family.retiree, evidence: {
      pension: { paymentId: `cedar-payment:${day}`, receiptId: `cedar-receipt:${day}`,
        withholding: [{ jurisdiction: "US:FEDERAL", taxYear: "2026", amount: money("37.16") }] },
    } });
  }
  const ssa = journal.filter(tx => tx.type === "ssa_medicare_same_event");
  expect(ssa.map(tx => tx.legs.filter(leg => leg.type === "income" || leg.type === "expense")
    .map(leg => [leg.type, leg.amount]))).toEqual([[["expense", money("91.37")], ["income", money("1277.81")]]]);
  expect(journal.filter(tx => tx.type === "fixed_income_redemption")).toHaveLength(1);
  expect(journal.filter(tx => tx.type === "fsa_medical_expense_payment")).toHaveLength(1);
  expect(Object.values(actual.state.d2SettlementReceipts ?? {}).filter(row => row.kind === "fsa_paid_reimbursement"))
    .toMatchObject([{ eligibleExpense: money("83.28"), entitlementConsumed: money("70.19"),
      bankAccountId: family.checking, source: { sourceId: f.health.published.sourceId, memberId: family.worker } }]);
}, 30_000);

it("admits a complete two-member no-election original alongside the selected Treasury and debt writers", () => {
  const noElection = healthCase("no_election", 2, "combined-no-election", "benefits_debt_treasury");
  const selected = noElection.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const input = { compiled: selected.value.executable, runContext: noElection.runContext };
  const actual = runCompiledHouseholdProjection(input);
  expect(actual.reachedThrough).toBe(at("2026-03-01"));
  // With neither the $83.28 medical payment nor the $70.19 reimbursement,
  // the other BANK and Treasury effects are unchanged.
  expect(actual.periods.map(row => row.cash)).toEqual([money("2536.46"), money("3115.31")]);
  expect(actual.state.fsaRestrictedEvents).toBeUndefined();
  expect(authoritativeFsaRestrictedPlan(actual.state, noElection.health.scope)).toBeUndefined();
  expect(Object.values(actual.state.d2SettlementReceipts ?? {}).filter(row => row.kind === "fsa_paid_reimbursement"))
    .toEqual([]);
  expect(actual.periods.flatMap(row => row.transactions).filter(tx => tx.type === "fixed_income_redemption"))
    .toHaveLength(1);
  expect(canonicalSerialize(reference(input).state)).toBe(canonicalSerialize(actual.state));
});

it("rolls back the composed February candidate and keeps the valid January BANK, lot and claim prefix", () => {
  const invalid = healthCase("premature_grant", 2, "combined-invalid", "benefits_debt_treasury");
  const selected = invalid.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const input = { compiled: selected.value.executable, runContext: invalid.runContext };
  const actual = runCompiledHouseholdProjection(input);
  expect(actual.diagnostics).toContainEqual(expect.objectContaining({ code: "source_not_qualified",
    message: expect.stringContaining("Evidence predates its source as-of") }));
  expect(actual).toMatchObject({ status: "incomplete", reachedThrough: at("2026-02-01"), stoppedAt: at("2026-02-01") });
  expect(actual.periods.map(row => row.cash)).toEqual([money("2453.18")]);
  expect(actual.state.positions[family.tips]).toMatchObject({ carryingValue: money("1056"), fixedIncome: { basis: money("1056") } });
  expect(actual.state.positions[family.ee]).toMatchObject({ carryingValue: money("0"), fixedIncome: { basis: money("0") } });
  expect(authoritativeFsaRestrictedPlan(actual.state, invalid.health.scope)?.balance.currentRemaining).toEqual(money("298.57"));
  expect(Object.values(actual.state.d2SettlementReceipts ?? {}).filter(row => row.kind === "fsa_paid_reimbursement")).toEqual([]);
  expect(canonicalSerialize(reference(input).state)).toBe(canonicalSerialize(actual.state));
});

it("restores the composed February journal and reobserves the FSA inventory on warm and cold replay", () => {
  const response = executeForecastWorkerRequest(f.message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
  expect(response.result).toMatchObject({ requiresBenefitSourceObservation: true, requiresHealthSourceObservation: true,
    requiresFixedIncomeSourceObservation: true, requiresConsumerDebtObservation: true, reachedThrough: at("2026-03-01") });
  expect(response.result.points.map(point => point.cash.amount)).toEqual(["2453.18", "3102.22"]);
  const wire = JSON.parse(JSON.stringify(householdEvidenceProof(response.result.points)));
  const cold = restoreHouseholdForecastEvidence(wire, f.model);
  expect(restoreHouseholdForecastEvidence(wire, f.model)).toBe(cold);
  const selected = f.select();
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  const actual = runCompiledHouseholdProjection({ compiled: selected.value.executable, runContext: f.runContext });
  const replay = replayHouseholdForecastWindow(cold, f.periods[1]!);
  expect(canonicalSerialize(replay.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(replay.periods[0]!.transactions)).toBe(canonicalSerialize(actual.periods[1]!.transactions));
  f.health.control.inventoryWithdrawn = true;
  try {
    expect(() => restoreHouseholdForecastEvidence(wire, f.model)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(JSON.parse(JSON.stringify(wire)), f.model)).toThrow();
    expect(() => replayHouseholdForecastWindow(cold, f.periods[1]!)).toThrow();
  } finally {
    f.health.control.inventoryWithdrawn = false;
  }
}, 30_000);

it.each([
  [0, "2026-01-01", { cashChange: "1989.93", health: { medicalPaid: "83.28", medicalReimbursed: "0" } }],
  [1, "2026-02-01", { cashChange: "649.04", benefitWithholding: "37.16", health: { medicalPaid: "0", medicalReimbursed: "70.19" },
    issuerCardMinimums: [{ stage: "due", statementId: "cedar-card-january", liabilityId: debtIds.card,
      dueDate: "2026-02-20", paymentTransactionIds: ["issuer-card-payment:cedar-card-bank-payment"],
      required: { amount: "30", currency: "USD" }, credited: { amount: "22.05", currency: "USD" },
      unpaid: { amount: "7.95", currency: "USD" } }] }],
] as const)("releases composed month %i through an independently registered fresh worker", (index, day, detail) => {
  const baseline = fresh({ mode: "available", cohort: "combined", request: f.message });
  const { response } = baseline;
  if (response.outcome !== "result" || !("result" in response) || !("points" in response.result))
    throw new Error(JSON.stringify(response));
  const forecast = response.result;
  expect(forecast).toMatchObject({ requiresBenefitSourceObservation: true, requiresHealthSourceObservation: true,
    requiresFixedIncomeSourceObservation: true, requiresConsumerDebtObservation: true, reachedThrough: at("2026-03-01") });
  expect(forecast.points.map(point => point.cash.amount)).toEqual(["2453.18", "3102.22"]);
  const selection = { operation: "monthly_evidence" as const, startIndex: index, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(forecast, selection);
  expect(points.map(point => point.periodStart)).toEqual([at(day)]);
  const fingerprint = points[0]?.traceRefs.find(ref => ref.replayArtifact !== undefined)?.traceId;
  if (fingerprint === undefined) throw new Error(`Missing replay trace for ${day}`);
  const outcome = fresh({ mode: "available", cohort: "combined", request: {
    ...selection, requestId: 2, fingerprint, points, source: { model: f.model, basis,
      ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) },
  } });
  expect(outcome.projected).toMatchObject({ ...selection, requestId: 2, fingerprint, sourceIdentityMatched: true,
    ownership: "transported_source" });
  expect(outcome.response).toMatchObject({ ...selection, requestId: 2, fingerprint, outcome: "result",
    sourceIdentityMatched: true, ownership: "transported_source", measurements: { restore: { cache: "cold" } }, detail });
}, 30_000);
