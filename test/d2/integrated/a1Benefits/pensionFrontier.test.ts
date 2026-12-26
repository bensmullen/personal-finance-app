import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { beforeAll, expect, it } from "vitest";
import { compileHouseholdKernelForRun, restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { boundedEvidencePoints, householdEvidenceProof, type HouseholdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { replayHouseholdForecastWindow, runCompiledHouseholdProjection, runHouseholdForecastSummary } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { portableHouseholdParticipant, restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { instant } from "../../../../src/time/index.js";
import { USD } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { bank, uuid } from "../medicareBank/scenario.js";
import { installPensionPublishers, pensionForecastRequest } from "./pensionScenario.js";

let indexed: NonNullable<ReturnType<typeof installPensionPublishers>["indexed"]>;
beforeAll(() => { indexed = installPensionPublishers({ proportional: true, months: [1, 2, 3, 12, 24] }).indexed!; });

function baseline(months: number) {
  const message = pensionForecastRequest(months, false, true);
  const response = executeForecastWorkerRequest(message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result) || response.result.points.length !== months)
    throw new Error(`Expected the full synthetic pension forecast: ${JSON.stringify(response)}`);
  return { message, response, result: response.result };
}

function fresh(months: number, request: unknown, coldBasis?: HouseholdEvidenceProof, install = true) {
  const directory = mkdtempSync(join(tmpdir(), "pension-frontier-"));
  const input = join(directory, "request.json");
  try {
    writeFileSync(input, JSON.stringify({ request, install, fixtureMonths: months, proportional: true, coldBasis }), { mode: 0o600 });
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL("./pensionWorker.ts", import.meta.url))], { env: { ...process.env, PFM_A1_TEST_REQUEST_PATH: input, PFM_MIXED_MEDICARE_PAYLOAD: "1" },
      encoding: "utf8", timeout: 8000, maxBuffer: 2 * 1024 * 1024 });
    expect(child.status, `${child.error?.message ?? ""}\n${child.stderr.slice(-2048)}`).toBe(0);
    return JSON.parse(child.stdout);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function compiled(months: number) {
  const { model, request } = pensionForecastRequest(months, false, true);
  const end = instant(`${request.dataCutoff}T00:00:00.000Z`);
  const runContext = createRunContext({ runId: runId(request.runIdentity), scenarioId: scenarioId(uuid(6)), asOf: end,
    dataCutoff: end, simulationStart: instant("2026-01-01T00:00:00.000Z"), simulationEnd: end, baseCurrency: USD });
  const result = compileHouseholdKernelForRun(model, request.compiler, runContext);
  if (result.status !== "compiled") throw new Error(JSON.stringify(result.diagnostics));
  return { ...result.value, runContext };
}

it("posts exact gross and withheld cents and agrees with the reference and summary", () => {
  const { executable, kernel, runContext } = compiled(1);
  const input = { compiled: executable, runContext };
  const detail = runCompiledHouseholdProjection(input), frozen = reference(input);
  const summary = runHouseholdForecastSummary({ kernel, overlay: executable, runContext });
  expect(detail.reachedThrough).toBe(runContext.simulationEnd);
  expect(canonicalSerialize(frozen.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(frozen.periods[0]?.transactions)).toBe(canonicalSerialize(detail.periods[0]?.transactions));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(detail.state));
  expect(detail.state.accounts[bank()]?.cash.amount.toString()).toBe("6184.56");
  expect(detail.periods[0]?.statements.income.amount.toString()).toBe("1234.56");
  expect(Object.values(detail.state.d2PostedTransactions ?? {})).toHaveLength(1);
  expect(Object.values(detail.state.positions).filter(position => position.quantity.unit.code === "usd_tax_credit")
    .map(position => position.carryingValue.amount.toString())).toEqual(["50"]);
});

it.each(["changeSecondBank", "wrongSecondOwner", "omitSecondHistory"] as const)("preserves the valid earlier journal when the second installment has %s", fault => {
  const { executable, runContext } = compiled(2);
  indexed.controls[fault] = true;
  try {
    const result = runCompiledHouseholdProjection({ compiled: executable, runContext });
    expect(result.status).toBe("incomplete");
    expect(result.periods).toHaveLength(1);
    expect(result.state.accounts[bank()]?.cash.amount.toString()).toBe("6234.56");
    expect(Object.values(result.state.d2PostedTransactions ?? {})).toHaveLength(1);
  } finally { indexed.controls[fault] = false; }
});

it("observes zero survivor installments without posting cash or inventing withholding", () => {
  const { result } = baseline(3);
  expect(result.points.map(point => point.cash.amount)).toEqual(["6234.56", "6234.56", "6234.56"]);
  expect(result.points.map(point => point.benefitIncome?.length ?? 0)).toEqual([1, 0, 0]);
  const { runContext, executable } = compiled(3);
  const portable = portableHouseholdParticipant(executable.participants!.find(participant => participant.id === "d2_pension")!);
  expect(portable.codec).toBe("d2-pension/v2");
  expect(() => restoreHouseholdParticipant({ ...portable, codec: "d2-pension/v1", version: "pension-household/v1" })).toThrow("HOUSEHOLD_PARTICIPANT_CODEC_MISMATCH");
  const oracle = reference({ compiled: executable, runContext });
  expect(oracle.reachedThrough).toBe(runContext.simulationEnd);
  expect(Object.values(oracle.state.d2PostedTransactions ?? {})).toHaveLength(1);
});

it("reports unsupported in a fresh worker without independent frontier publishers", () => {
  const message = pensionForecastRequest(2, false, true);
  expect(fresh(2, message, undefined, false)).toMatchObject({ outcome: "result", result: { status: "unavailable",
    diagnostics: [expect.objectContaining({ code: "PENSION_PUBLISHER_FRONTIER_UNSUPPORTED" })] } });
});

function monthly() {
  const { message, result } = baseline(2);
  const selection = { operation: "monthly_evidence" as const, startIndex: 1, liabilityId: "" };
  const { points, basis } = boundedEvidencePoints(result, selection);
  const request = { ...selection, requestId: 2, points, fingerprint: points[0]!.traceRefs.find(row => row.replayArtifact !== undefined)!.traceId,
    source: { basis, model: message.model, ...(result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: result.diagnosticCatalogs }) } };
  return { request, basis };
}

it("releases exact survivor evidence in an independently registered fresh worker", () => {
  const { request } = monthly();
  expect(fresh(2, request)).toMatchObject({ outcome: "result", sourceIdentityMatched: true, detail: {
    income: "617.28", deposited: "617.28", benefitWithholding: "0" } });
});

it("observes publisher withdrawal after the last progress callback and a supersession on warm restore", () => {
  const { request, basis } = monthly();
  try {
    let projected = false;
    const rejected = executeForecastWorkerRequest(request, { now: () => 0 }, event => {
      if (event.outcome === "progress" && event.phase === "projected") { projected = true; indexed.controls.revoked = true; }
    });
    expect(projected).toBe(true);
    expect(rejected).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
    expect(rejected).not.toHaveProperty("detail");
  } finally { indexed.controls.revoked = false; }
  indexed.controls.revised = true;
  try { expect(() => restoreHouseholdForecastEvidence(basis, request.source.model)).toThrow(); }
  finally { indexed.controls.revised = false; }
});

it("bounds original BANK/history bytes and worker transport across 1, 12 and 24 months", () => {
  const samples = [[1, "6184.56"], [12, "13024.64"], [24, "20432"]].map(([horizon, cash]) => {
    const months = Number(horizon);
    indexed.reset();
    const { message, response, result } = baseline(months);
    expect(result.points.at(-1)?.cash.amount).toBe(cash);
    const basis = householdEvidenceProof(result.points)!;
    expect(basis.encoded).not.toContain('"confirmations"');
    const baselineReads = indexed.snapshot();
    const restored = fresh(months, message, basis);
    expect(restored).toMatchObject({ cash, pensionTransactions: 1 });
    const cold = restored.frontierCounts as ReturnType<typeof indexed.snapshot>;
    const transported = JSON.parse(JSON.stringify(basis));
    const warmArtifact = restoreHouseholdForecastEvidence(transported, message.model);
    indexed.reset();
    expect(restoreHouseholdForecastEvidence(transported, message.model)).toBe(warmArtifact);
    const warm = indexed.snapshot();
    if (months === 24) {
      const sparse = replayHouseholdForecastWindow(warmArtifact, warmArtifact.periods[12]!.period);
      expect(sparse.periods[0]?.cash.amount.toString()).toBe("13641.92");
      expect(Object.values(sparse.state.d2PostedTransactions ?? {})).toHaveLength(13);
    }
    for (const role of ["bank", "history"] as const) {
      expect(baselineReads[role].installments).toBeGreaterThanOrEqual(months);
      expect(cold[role].seeds).toBe(1);
      expect(cold[role].installments).toBeGreaterThanOrEqual(months);
      expect(warm[role].seeds).toBe(0);
      expect(warm[role].installments).toBeGreaterThanOrEqual(months);
    }
    return { baselineReads, cold, warm, archive: Buffer.byteLength(basis.encoded),
      request: serialize(message).byteLength, response: serialize(response).byteLength };
  });
  console.info("Synthetic pension frontier 1/12/24 source and transport bytes", JSON.stringify(samples));
  const [one, twelve, twentyFour] = samples;
  for (const phase of ["baselineReads", "cold", "warm"] as const) for (const role of ["bank", "history"] as const) {
    for (const metric of ["returnedBytes", "immutableBytesRead", "installments", "frontierReads"] as const) {
      expect(twelve![phase][role][metric]).toBeGreaterThan(one![phase][role][metric]);
      expect.soft(twentyFour![phase][role][metric], `${phase} ${role} ${metric}`).toBeLessThanOrEqual(twelve![phase][role][metric] * 2.5);
    }
  }
  for (const field of ["archive", "request", "response"] as const)
    expect(twentyFour![field]).toBeLessThanOrEqual(twelve![field] * 2.5);
}, 40_000);
