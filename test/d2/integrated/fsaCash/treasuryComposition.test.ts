import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { compileHouseholdKernelForRun, restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { boundedEvidencePoints } from "../../../../src/application/mortgageChartData.js";
import type { JsonObject } from "../../../../src/application/personalMvp.js";
import { qualifyFixedIncomeEvent } from "../../../../src/simulation/d2/fixedIncome/settlementQualification.js";
import { recognizeFixedIncomeTaxEconomics } from "../../../../src/simulation/tax/participant.js";
import { replayHouseholdForecastWindow, runCompiledHouseholdProjection, runHouseholdForecastSummary } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { instant } from "../../../../src/time/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import type { EvidenceWorkerRequest } from "../../../../ui/forecast/protocol.js";
import { ids } from "./scenario.js";
import { eeHolding, installTreasuryFsaPublishers, treasuryFsaScenario, treasuryHolding } from "./treasuryScenario.js";

let elected: ReturnType<typeof treasuryFsaScenario>, none: typeof elected, sale: typeof elected, cashOnly: typeof elected;
beforeAll(() => {
  elected = treasuryFsaScenario();
  none = treasuryFsaScenario("no_election");
  sale = treasuryFsaScenario("sale");
  cashOnly = treasuryFsaScenario("no_treasury");
  installTreasuryFsaPublishers([elected, none, sale, cashOnly]);
});

const compile = ({ message, context }: typeof elected) => compileHouseholdKernelForRun(message.model, message.request.compiler, context);
function baseline(f = elected) {
  const response = executeForecastWorkerRequest(f.message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result) || response.result.points.length !== 2)
    throw new Error(`Expected a two-month selected result: ${JSON.stringify(response)}`);
  return response.result;
}

function fresh(request: EvidenceWorkerRequest, mode: "elected" | "no_election" = "elected", withdraw = false) {
  const directory = mkdtempSync(join(tmpdir(), "fsa-treasury-"));
  const path = join(directory, "evidence.json");
  try {
    writeFileSync(path, JSON.stringify({ request, withdraw, mode }), { mode: 0o600 });
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL("./treasuryWorker.ts", import.meta.url))], { env: { ...process.env, PFM_TREASURY_FSA_REQUEST: path },
      encoding: "utf8", timeout: 8000, maxBuffer: 2 * 1024 * 1024 });
    expect(child.status, `${child.error?.message ?? ""}\n${child.stderr.slice(-2048)}`).toBe(0);
    return JSON.parse(child.stdout);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

it("runs both owners from the full two-person model through posting, tax and replay", () => {
  const result = compile(elected);
  if (result.status !== "compiled") throw new Error(JSON.stringify(result.diagnostics));
  const { executable, kernel } = result.value;
  const runContext = elected.context;
  const interest = elected.message.request.compiler.fixedIncomeSources!.flatMap(selection => {
    const tax = qualifyFixedIncomeEvent(selection, runContext);
    if (tax.status !== "qualified") throw new Error(JSON.stringify(tax));
    return recognizeFixedIncomeTaxEconomics(tax.event).taxEconomics.map(row => row.income.taxableInterest.amount.toString());
  });
  expect(interest.sort()).toEqual(["10.4", "3.03", "40"]);
  const detail = runCompiledHouseholdProjection({ compiled: executable, runContext });
  const frozen = reference({ compiled: executable, runContext });
  const summary = runHouseholdForecastSummary({ kernel, overlay: executable, runContext });
  expect(detail.reachedThrough).toBe(runContext.simulationEnd);
  expect(canonicalSerialize(frozen.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(frozen.periods.map(period => period.transactions))).toBe(canonicalSerialize(detail.periods.map(period => period.transactions)));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(detail.state));
  expect(detail.state.accounts[ids.bank]?.cash.amount.toString()).toBe("1500");
  expect(detail.state.accounts[elected.bankAccountId]?.cash.amount.toString()).toBe("113.43");
  expect(detail.periods.map(period => period.statements.income.amount.toString())).toEqual(["50.4", "0"]);
  const tips = detail.state.positions[treasuryHolding], ee = detail.state.positions[eeHolding];
  expect(tips?.carryingValue.amount.toString()).toBe("1040");
  expect(tips?.fixedIncome?.basis?.amount.toString()).toBe("1040");
  expect(ee?.quantity.amount.isZero()).toBe(true);
  expect(ee?.fixedIncome?.basis?.amount.toString()).toBe("0");
  const actual = detail.periods.flatMap(period => period.transactions);
  expect(actual.filter(tx => tx.type === "fsa_medical_expense_payment")).toHaveLength(1);
  expect(actual.filter(tx => tx.type === "fsa_expense_reimbursement")).toHaveLength(1);
  expect(actual.flatMap(tx => tx.legs).filter(leg => leg.type === "cash" && leg.accountId === elected.bankAccountId)
    .map(leg => leg.amount.amount.toString()).sort()).toEqual(["10.4", "103.03"]);
  const forecast = baseline();
  expect(forecast.points.map(point => point.cash.amount)).toEqual(["1413.43", "1613.43"]);
  const { basis, points } = boundedEvidencePoints(forecast, { operation: "monthly_evidence", startIndex: 1, liabilityId: "" });
  const transported = JSON.parse(JSON.stringify(basis));
  const restored = restoreHouseholdForecastEvidence(transported, elected.message.model);
  const replay = replayHouseholdForecastWindow(restored, { start: instant(points[0]!.periodStart), end: instant(points[0]!.periodEnd) });
  expect(canonicalSerialize(replay.state)).toBe(canonicalSerialize(detail.state));
  expect(restoreHouseholdForecastEvidence(transported, elected.message.model)).toBe(restored);
  elected.withdraw(true);
  try { expect(() => restoreHouseholdForecastEvidence(transported, elected.message.model)).toThrow(); }
  finally { elected.withdraw(false); }
});

it("keeps two genuine no-election members and preserves the Treasury-only cash movement", () => {
  const forecast = baseline(none);
  expect(forecast.requiresHealthSourceObservation).toBe(true);
  expect(forecast.points.map(point => point.cash.amount)).toEqual(["1613.43", "1613.43"]);
});

it("releases a Treasury-only month with two authenticated no-election members in a fresh worker", () => {
  const forecast = baseline(none);
  const selection = { operation: "monthly_evidence" as const, startIndex: 0, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(forecast, selection);
  const request = { ...selection, requestId: 2, points, fingerprint: points[0]!.traceRefs.find(row => row.replayArtifact !== undefined)!.traceId,
    source: { model: none.message.model, basis, ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) } };
  const { response } = fresh(request, "no_election");
  expect(response).toMatchObject({ outcome: "result", sourceIdentityMatched: true, detail: { cashChange: "113.43" } });
  expect(response).not.toHaveProperty("detail.health");
}, 12_000);

it("keeps the existing cash-only FSA route when no Treasury issuer is selected", () => {
  expect(baseline(cashOnly).points.map(point => point.cash.amount)).toEqual(["1300", "1500"]);
});

it("rejects an authored sale of the Treasury-owned lot even for an authenticated full model", () => {
  expect(compile(sale)).toMatchObject({ status: "unsupported", diagnostics: [expect.objectContaining({ code: "D1B_DOMAIN_UNSUPPORTED" })] });
});

it("rejects the right inventory for a different canonical model or cutoff", () => {
  const { message, context } = elected;
  const changed = { ...message.model, objects: { ...message.model.objects, Account: message.model.objects.Account!.map(value => {
    const row = value as JsonObject;
    return row.account_id === ids.bank ? { ...row, opening_balance: "1500.01" } : row;
  }) } };
  const filtered = { ...message.model, objects: { ...message.model.objects, Investment: [] } };
  for (const model of [changed, filtered]) expect(compileHouseholdKernelForRun(model, message.request.compiler, context)).toMatchObject({ status: "invalid_model" });
  expect(compileHouseholdKernelForRun(message.model, message.request.compiler, { ...context, dataCutoff: instant("2029-12-30T00:00:00.000Z") }))
    .toMatchObject({ status: "invalid_model" });
});

it.each([[0, "200", "0"], [1, "0", "200"]] as const)("requalifies the full model in a fresh worker for month %i", (startIndex, paid, reimbursed) => {
  const forecast = baseline();
  const selection = { operation: "monthly_evidence" as const, startIndex, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(forecast, selection);
  const request = { ...selection, requestId: 2, points, fingerprint: points[0]!.traceRefs.find(row => row.replayArtifact !== undefined)!.traceId,
    source: { model: elected.message.model, basis, ...(forecast.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: forecast.diagnosticCatalogs }) } };
  expect(fresh(request)).toMatchObject({ phases: expect.arrayContaining(["projected"]), response: { outcome: "result", sourceIdentityMatched: true,
    detail: { health: { medicalPaid: paid, medicalReimbursed: reimbursed } } } });
  if (startIndex === 1) expect(fresh(request, "elected", true)).toMatchObject({ phases: expect.arrayContaining(["projected"]),
    response: { outcome: "error", sourceIdentityMatched: false } });
}, 25_000);
