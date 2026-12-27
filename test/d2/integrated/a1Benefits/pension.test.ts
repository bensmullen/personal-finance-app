import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { serialize } from "node:v8";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { boundedEvidencePoints, householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import type { EvidenceWorkerRequest } from "../../../../ui/forecast/protocol.js";
import { inspectMonthlyMoney } from "../../../../src/application/monthlyMoney.js";
import { compileHouseholdKernelForRun } from "../../../../src/application/householdProjection.js";
import { runCompiledHouseholdProjection, runHouseholdForecastSummary } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { instant } from "../../../../src/time/index.js";
import { USD } from "../../../../src/values/index.js";
import { uuid } from "../medicareBank/scenario.js";
import { installPensionPublishers, pensionForecastRequest, pensionOriginalBookBytes } from "./pensionScenario.js";
let publisher: ReturnType<typeof installPensionPublishers>;
beforeAll(() => { publisher = installPensionPublishers(); });

function fresh(install: boolean, coldBasis?: unknown, includeSsa = false, selected?: EvidenceWorkerRequest) {
  const directory = mkdtempSync(join(tmpdir(), "a1-fresh-worker-"));
  const input = join(directory, "request.json");
  try {
    const fixtureMonths = includeSsa ? 1 : 2;
    const payload = JSON.stringify({ request: selected ?? pensionForecastRequest(fixtureMonths, includeSsa), install, fixtureMonths, coldBasis });
    writeFileSync(input, payload, { mode: 0o600 });
    const started = performance.now();
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL("./pensionWorker.ts", import.meta.url))], { env: { ...process.env, PFM_A1_TEST_REQUEST_PATH: input, PFM_MIXED_MEDICARE_PAYLOAD: "1" },
      encoding: "utf8",
      // Bound the independently spawned Vite/Node cold worker without mistaking
      // CI module-loader contention for a failed economic/replay assertion.
      // Preserve every source, replay and money oracle below.
      timeout: 8000, maxBuffer: 2 * 1024 * 1024 });
    const phases = (child.stderr ?? "").split(/\r?\n/).filter(line => line.startsWith("A1_WORKER_PHASE ")).slice(-32);
    const diagnostics = { operation: selected?.operation ?? (coldBasis === undefined ? "baseline_forecast" : "cold_restore"),
      childMs: Math.round(performance.now() - started), requestBytes: Buffer.byteLength(payload), phases };
    console.info("A1 cold worker phases", diagnostics);
    expect(child.status, `${child.error?.message ?? ""}\n${JSON.stringify(diagnostics)}\n${(child.stderr ?? "").slice(-2048)}`).toBe(0);
    return JSON.parse(child.stdout);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

it("posts the elected participant and survivor deposits through the ordinary production worker with independent publishers", () => {
  const result = fresh(true);
  expect(result).toMatchObject({ outcome: "result", result: { status: "incomplete", requiresBenefitSourceObservation: true, points: [
    expect.objectContaining({ cash: { amount: "6234.56", currency: "USD" }, statementIncome: { amount: "1234.56", currency: "USD" } }),
    expect.objectContaining({ cash: { amount: "6851.84", currency: "USD" }, statementIncome: { amount: "617.28", currency: "USD" } }),
  ] } });
});

it("restores the combined month from a transported proof in an independently registered worker", () => {
  const started = performance.now();
  const request = pensionForecastRequest(1, true);
  const response = executeForecastWorkerRequest(request, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Expected combined forecast points");
  const selection = { operation: "monthly_evidence" as const, startIndex: 0, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(response.result, selection);
  const selected: EvidenceWorkerRequest = { ...selection, requestId: 2, points,
    fingerprint: points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId,
    source: { basis, model: request.model, ...(response.result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: response.result.diagnosticCatalogs }) } };
  console.info("A1 cold worker parent proof", { elapsedMs: Math.round(performance.now() - started), proofBytes: Buffer.byteLength(basis.encoded) });
  expect(fresh(true, undefined, true, selected)).toMatchObject({ outcome: "result", sourceIdentityMatched: true,
    ownership: "transported_source", measurements: { restore: { cache: "cold" } },
    detail: { income: "2734.56", deposited: "2384.56", benefitWithholding: "150", medicareDeduction: "200",
      benefits: expect.arrayContaining([expect.objectContaining({ family: "pension", gross: "1234.56", net: "1184.56", withholding: "50" }),
        expect.objectContaining({ family: "ssa", gross: "1500", net: "1200", withholding: "100", medicare: "200" })]) } });
}, 15_000);

it("agrees with the independent household evaluator on the combined actual journal, claims and credits", () => {
  const { request, model } = pensionForecastRequest(1, true);
  const runContext = createRunContext({ runId: runId(request.runIdentity), scenarioId: scenarioId(uuid(6)), asOf: instant("2026-02-01T00:00:00.000Z"),
    dataCutoff: instant("2026-02-01T00:00:00.000Z"), simulationStart: instant("2026-01-01T00:00:00.000Z"), simulationEnd: instant("2026-02-01T00:00:00.000Z"), baseCurrency: USD });
  const compiled = compileHouseholdKernelForRun(model, request.compiler, runContext);
  expect(compiled.status).toBe("compiled");
  if (compiled.status !== "compiled") throw new Error("Expected selected source compilation");
  const input = { compiled: compiled.value.executable, runContext };
  const detail = runCompiledHouseholdProjection(input), oracle = reference(input);
  const summary = runHouseholdForecastSummary({ kernel: compiled.value.kernel, overlay: compiled.value.executable, runContext });
  expect(detail.periods).toHaveLength(1);
  expect(oracle.periods).toHaveLength(1);
  expect(canonicalSerialize(detail.periods[0]!.transactions)).toEqual(canonicalSerialize(oracle.periods[0]!.transactions));
  expect(canonicalSerialize(detail.state)).toEqual(canonicalSerialize(oracle.state));
  expect(canonicalSerialize(detail.outputCapabilities)).toEqual(canonicalSerialize(oracle.outputCapabilities));
  expect(detail.status).toBe("incomplete");
  expect(oracle.status).toBe(detail.status);
  expect(summary.periods[0]!.cash.amount.toString()).toBe("7384.56");
  expect(summary.periods[0]!.investmentValue.amount.toString()).toBe("0");
  expect(summary.periods[0]!.assets.amount.toString()).toBe("7534.56");
  expect(detail.periods[0]!.statements.income.amount.toString()).toBe("2734.56");
  expect(Object.values(detail.state.positions).filter(position => position.quantity.unit.code === "usd_tax_credit").map(position => position.carryingValue.amount.toString())).toEqual(["150"]);
  expect(Object.values(detail.state.d2PostedTransactions ?? {})).toHaveLength(2);
});

it("reobserves the original pension publisher after the final monthly evidence progress callback", () => {
  const request = pensionForecastRequest(2);
  const response = executeForecastWorkerRequest(request, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Expected selected pension forecast");
  const selection = { operation: "monthly_evidence" as const, startIndex: 1, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(response.result, selection);
  const selected: EvidenceWorkerRequest = { ...selection, requestId: 2, points,
    fingerprint: points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId,
    source: { basis, model: request.model, ...(response.result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: response.result.diagnosticCatalogs }) } };
  try {
    let reachedCallback = false;
    const result = executeForecastWorkerRequest(selected, { now: () => 0 }, event => {
      if (event.outcome === "progress" && event.phase === "projected") { reachedCallback = true; publisher.controls.revoked = true; }
    });
    expect(reachedCallback).toBe(true);
    expect(result).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
  } finally { publisher.controls.revoked = false; }
});

it("rejects altered deposited benefit cents in selected evidence even with the authentic source proof", () => {
  const request = pensionForecastRequest(1, true);
  const response = executeForecastWorkerRequest(request, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Expected combined forecast points");
  const selection = { operation: "monthly_evidence" as const, startIndex: 0, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(response.result, selection);
  const point = points[0]!;
  const fingerprint = point.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
  const selected: EvidenceWorkerRequest = { ...selection, requestId: 2, points: [{ ...point,
    benefitIncome: point.benefitIncome!.map(row => row.family === "ssa" ? { ...row,
      deposited: { amount: "1200.01", currency: "USD" } } : row) }], fingerprint,
    source: { basis, model: request.model, ...(response.result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: response.result.diagnosticCatalogs }) } };
  expect(point.benefitIncome!.find(row => row.family === "ssa")?.deposited.amount).toBe("1200");
  expect(executeForecastWorkerRequest(selected, { now: () => 0 })).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
});

it("posts both independent benefit families through the same ordinary worker and reports the actual deduction and credit", () => {
  const response = fresh(true, undefined, true);
  // Keep failed-case evidence bounded to the actual read model fields. The
  // full response also carries a large portable archive and telemetry.
  expect(response.outcome).toBe("result");
  expect(response.result.status).toBe("incomplete");
  expect(response.result.requiresBenefitSourceObservation).toBe(true);
  expect(response.result.points).toHaveLength(1);
  const { cash, statementIncome, benefitIncome, outputCapabilities } = response.result.points[0];
  expect({ cash, statementIncome }).toEqual({ cash: { amount: "7384.56", currency: "USD" }, statementIncome: { amount: "2734.56", currency: "USD" } });
  expect(benefitIncome).toHaveLength(2);
  expect(benefitIncome).toEqual(expect.arrayContaining([
    expect.objectContaining({ family: "pension", gross: { amount: "1234.56", currency: "USD" }, deposited: { amount: "1184.56", currency: "USD" },
      withheld: { amount: "50", currency: "USD" }, medicareDeduction: { amount: "0", currency: "USD" } }),
    expect.objectContaining({ family: "ssa", gross: { amount: "1500", currency: "USD" }, deposited: { amount: "1200", currency: "USD" },
      withheld: { amount: "100", currency: "USD" }, medicareDeduction: { amount: "200", currency: "USD" } }),
  ]));
  expect(outputCapabilities.statementIncome.status).toBe("complete");
  expect(outputCapabilities.ssaWithholdingCredit.status).toBe("complete");
  expect(outputCapabilities.netWorth).toMatchObject({ status: "incomplete", dependency: "tax_affected", diagnostics: expect.any(Array) });
  expect(outputCapabilities.netWorth.diagnostics.length).toBeGreaterThan(0);
});

it("requires publisher registration after a cold restore of the pension forecast", () => {
  const response = executeForecastWorkerRequest(pensionForecastRequest(), { now: () => 0 });
  expect(response.outcome).toBe("result");
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Expected pension forecast points");
  const basis = householdEvidenceProof(response.result.points);
  expect(basis).toBeDefined();
  const detail = inspectMonthlyMoney(response.result.points[1]!, pensionForecastRequest().model);
  expect(detail).toMatchObject({ income: "617.28", deposited: "617.28", otherReceipts: "0", benefits: [expect.objectContaining({ family: "pension", gross: "617.28", net: "617.28", withholding: "0" })] });
  expect(fresh(false, basis)).toEqual({ rejected: true });
});

it("keeps ordinary worker, replay and publisher read counts proportional across original histories", () => {
  const sizes = [1, 12, 24].map(months => {
    publisher.calls.clear();
    publisher.payloadBytes.clear();
    const request = pensionForecastRequest(months);
    const response = executeForecastWorkerRequest(request, { now: () => 0 });
    if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Expected pension forecast points");
    expect(response.result.points).toHaveLength(months);
    const basis = householdEvidenceProof(response.result.points)!;
    const distinct = new Set(response.result.points.flatMap(point => point.traceRefs.flatMap(ref => ref.replayArtifact === undefined ? [] :
      [(ref.replayArtifact as { basis: { encoded: string } }).basis.encoded])));
    expect(distinct.size).toBe(1);
    const entitlement = `entitlement-${months}`;
    const reads = [...publisher.calls].filter(([key]) => key.endsWith(`:${entitlement}`)).reduce((sum, [, count]) => sum + count, 0);
    const fullReplyBytes = [...publisher.payloadBytes].filter(([key]) => key.endsWith(`:${entitlement}`)).reduce((sum, [, count]) => sum + count, 0);
    return { artifact: Buffer.byteLength(basis.encoded), worker: serialize(response.result).byteLength, reads,
      uniqueOriginalBytes: pensionOriginalBookBytes(months), fullReplyBytes };
  });
  for (const key of ["artifact", "worker", "reads", "uniqueOriginalBytes"] as const) {
    expect(sizes[0]![key]).toBeLessThan(sizes[1]![key]);
    expect(sizes[2]![key]).toBeLessThanOrEqual(sizes[1]![key] * 2.5);
  }
  // Each legacy provider read is an independently authenticated full book;
  // distinguish that compulsory reply volume from the compact stored artifact.
  expect(sizes[2]!.fullReplyBytes).toBeGreaterThan(sizes[1]!.fullReplyBytes);
});
