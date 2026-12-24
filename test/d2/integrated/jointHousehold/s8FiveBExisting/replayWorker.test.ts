import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { boundedEvidencePoints } from "../../../../../src/application/mortgageChartData.js";
import { replayHouseholdForecastWindow, runCompiledHouseholdProjection } from "../../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerResponse } from "../../../../../ui/forecast/protocol.js";
import { at, family } from "./household.js";
import { scenario } from "./scenario.js";
import { debtWorkerIdentity, workerIdentity, workerKey, type WorkerInput } from "./worker.js";
import { debtIds } from "./debt.js";
import { healthCase } from "./health.js";

const f = scenario(workerKey, workerIdentity, { measure: true });

function fresh(input: WorkerInput) {
  const directory = mkdtempSync(join(tmpdir(), "pfm-cedar-worker-"));
  try {
    const path = join(directory, "input.json");
    const wire = JSON.stringify(input);
    writeFileSync(path, wire, { mode: 0o600 });
    const child = spawnSync(process.execPath, [
      fileURLToPath(new URL("../../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL("./worker.ts", import.meta.url)), path, input.mode, input.cohort ?? "benefits",
    ], { encoding: "utf8", timeout: 8_000, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PFM_CEDAR_TEST_WORKER: "1", PFM_MIXED_MEDICARE_PAYLOAD: "1" } });
    expect(child.status, `${child.error?.message ?? ""}\n${child.stderr.slice(-4096)}`).toBe(0);
    const output: { response: ForecastWorkerResponse | EvidenceWorkerResponse; phases: string[]; responseBytes: number;
      observations: Record<string, { reads: number }> } = JSON.parse(child.stdout);
    return { ...output, requestBytes: Buffer.byteLength(wire) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function baseline() {
  const response = executeForecastWorkerRequest(f.message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
  const { result } = response;
  const selection = { operation: "monthly_evidence" as const, startIndex: 0, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(result, selection);
  const fingerprint = points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
  const message: EvidenceWorkerRequest = { ...selection, fingerprint, requestId: 2, points,
    source: { model: f.model, basis,
      ...(result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: result.diagnosticCatalogs }) } };
  return { result, message, basis };
}

it("releases source-qualified combined cash, net worth and gross/net benefits in an actual fresh worker", () => {
  const result = fresh({ mode: "available", request: f.message });
  expect(result.response).toMatchObject({ outcome: "result", result: {
    requiresBenefitSourceObservation: true, requiresFixedIncomeSourceObservation: true,
    points: [expect.objectContaining({
      periodStart: at("2026-01-01"), cash: { amount: "2577.82", currency: "USD" }, investmentValue: { amount: "1056" },
      netWorth: { amount: "3699.12" }, benefitIncome: expect.arrayContaining([
        expect.objectContaining({ family: "ssa", personId: family.worker, gross: { amount: "1277.81" },
          deposited: { amount: "1158.3" }, withheld: { amount: "28.14" }, medicareDeduction: { amount: "91.37" } }),
        expect.objectContaining({ family: "pension", personId: family.retiree, gross: { amount: "739.47" },
          deposited: { amount: "702.31" }, withheld: { amount: "37.16" } }),
      ]),
    })],
  } });
  expect(result.observations.EE?.reads).toBeGreaterThan(0);
  expect(result.observations["pension:plan"]?.reads).toBeGreaterThan(0);
  expect(result.responseBytes).toBeGreaterThan(result.requestBytes);
}, 30_000);

it("publishes the addressed liability and actual partial card minimum from a fresh debt worker", () => {
  const debt = scenario("fresh-cedar-debt", debtWorkerIdentity, { months: 2, debt: "funded", ssa: false });
  const output = fresh({ mode: "available", cohort: "debt", request: debt.message });
  expect(output.response).toMatchObject({ outcome: "result", result: {
    requiresConsumerDebtObservation: true, requiresBenefitSourceObservation: true, requiresFixedIncomeSourceObservation: true,
    points: [expect.objectContaining({ cash: { amount: "1378.16" } }), expect.objectContaining({
      cash: { amount: "1957.01" },
      revolvingDebtBalances: expect.arrayContaining([
        expect.objectContaining({ liabilityId: debtIds.card, balance: { amount: "161.42" } }),
        expect.objectContaining({ liabilityId: debtIds.heloc, balance: { amount: "60.05" } }),
      ]),
      issuerCardMinimums: expect.arrayContaining([
        expect.objectContaining({ statementId: "cedar-card-january", credited: { amount: "22.05" }, unpaid: { amount: "7.95" } }),
      ]),
    })],
  } });
  expect(output.observations["student:bank"]?.reads).toBeGreaterThan(0);
  expect(output.observations["credit_card:issuer"]?.reads).toBeGreaterThan(0);
}, 30_000);

it("reobserves a February FSA reimbursement beside a pension in a fresh worker's selected month", () => {
  const health = healthCase("elected", 2, "fresh");
  const response = executeForecastWorkerRequest(health.message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
  const selection = { operation: "monthly_evidence" as const, startIndex: 1, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(response.result, selection);
  const message: EvidenceWorkerRequest = { ...selection, requestId: 2, points,
    fingerprint: points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId,
    source: { basis, model: health.model,
      ...(response.result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: response.result.diagnosticCatalogs }) } };
  const result = fresh({ mode: "available", cohort: "health", request: message });
  expect(result.response).toMatchObject({ outcome: "result", sourceIdentityMatched: true, ownership: "transported_source",
    detail: { cashChange: "772.5", health: { medicalPaid: "0", medicalReimbursed: "70.19" },
      benefits: [expect.objectContaining({ family: "pension", gross: "739.47", net: "702.31", withholding: "37.16" })] },
  });
}, 30_000);

it("reconstructs the archived end state and exact journal through independent warm and cold observations", () => {
  const { basis } = baseline();
  const wire = JSON.parse(JSON.stringify(basis));
  const cold = restoreHouseholdForecastEvidence(wire, f.model);
  const warm = restoreHouseholdForecastEvidence(wire, f.model);
  expect(warm).toBe(cold);
  const { executable } = f.compile();
  const detail = runCompiledHouseholdProjection({ compiled: executable, runContext: f.runContext });
  const replay = replayHouseholdForecastWindow(cold, f.periods[0]!);
  expect(canonicalSerialize(replay.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(replay.periods[0]!.transactions)).toBe(canonicalSerialize(detail.periods[0]!.transactions));
  f.bank.fault.sourceId = "ee-redemption";
  f.bank.fault.mode = "wrong_direction";
  try {
    expect(() => restoreHouseholdForecastEvidence(wire, f.model)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(JSON.parse(JSON.stringify(basis)), f.model)).toThrow();
  } finally {
    delete f.bank.fault.sourceId;
    delete f.bank.fault.mode;
  }
}, 30_000);

it.each(["available", "unregistered", "withdraw_after_projection"] as const)("releases selected monthly evidence with %s source authority", mode => {
  const { message } = baseline();
  const result = fresh({ mode, request: message });
  if (mode === "available") {
    expect(result.response).toMatchObject({ outcome: "result", sourceIdentityMatched: true, ownership: "transported_source",
      measurements: { restore: { cache: "cold" } }, detail: {
        benefitWithholding: "65.3", medicareDeduction: "91.37", cashChange: "2114.57",
        benefits: expect.arrayContaining([
          expect.objectContaining({ family: "ssa", gross: "1277.81", net: "1158.3" }),
          expect.objectContaining({ family: "pension", gross: "739.47", net: "702.31" }),
        ]),
      } });
    expect(result.phases).toContain("projected");
  } else {
    expect(result.response).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
    expect(result.response).not.toHaveProperty("detail");
    expect(result.phases.includes("projected")).toBe(mode === "withdraw_after_projection");
  }
}, 30_000);
