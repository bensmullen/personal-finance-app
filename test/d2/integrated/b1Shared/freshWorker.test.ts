import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialize } from "node:v8";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { instant } from "../../../../src/time/index.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { inspectMonthlyMoney } from "../../../../src/application/monthlyMoney.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { installWorkerPublishers, workerRequest } from "./workerFixture.js";

it("requires out-of-band publishers on the production handler in a fresh process", () => {
  const request = workerRequest();
  const execute = (install: boolean, coldBasis?: unknown) => {
    const directory = mkdtempSync(join(tmpdir(), "b1-fresh-worker-"));
    const input = join(directory, "request.json");
    try {
      writeFileSync(input, JSON.stringify({ request, install, coldBasis }), { mode: 0o600 });
      const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("./freshWorker.ts", import.meta.url))], {
        env: { ...process.env, PFM_B1_TEST_REQUEST_PATH: input }, encoding: "utf8", timeout: 4_000, maxBuffer: 2 * 1024 * 1024,
      });
      expect(child.status, child.error?.message ?? child.stderr).toBe(0);
      return JSON.parse(child.stdout);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  let coldBasis: unknown;
  for (const install of [true, false]) {
    const response = execute(install);
    expect(response).toMatchObject({ outcome: "result", result: { status: "incomplete", requiresConsumerDebtObservation: true,
      points: [expect.objectContaining({ cash: { amount: install ? "2500" : "2000", currency: "USD" },
        liabilities: { amount: install ? "500" : "0", currency: "USD" }, statementIncome: { amount: "0", currency: "USD" },
        financingCashFlow: { amount: install ? "500" : "0", currency: "USD" } })],
    } });
    if (install) coldBasis = response.result.points[0].traceRefs.find((ref: { replayArtifact?: unknown }) => ref.replayArtifact !== undefined).replayArtifact.basis;
  }
  expect(coldBasis).toBeDefined();
  expect(execute(true, coldBasis)).toEqual({ cash: "2500", financing: "500", transactions: ["worker-draw-500"] });
  expect(execute(false, coldBasis)).toEqual({ rejected: true });
}, 20_000);

it("keeps the serialized worker request and portable debt results bounded across 1, 12 and 24 months", () => {
  const measure = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const sizes = [1, 12, 24].map(months => {
    const message = workerRequest(months, true);
    const compiler = message.request.compiler.liabilities!;
    const publisher = installWorkerPublishers(compiler.consumerDebtSources![0]!, message.request.runIdentity,
      instant(`${compiler.simulationEnd}T00:00:00.000Z`), true);
    const response = executeForecastWorkerRequest(message, { now: () => 0 });
    if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Expected a worker forecast with committed periods");
    expect(response.result.points).toHaveLength(months);
    expect(response.result.points.map(point => point.liabilities.amount)).toEqual(Array.from({ length: months }, (_, index) => String((index + 1) * 500)));
    const artifacts = response.result.points.flatMap(point => point.traceRefs.flatMap(ref => ref.replayArtifact === undefined ? []
      : [(ref.replayArtifact as { basis: { encoded: string } }).basis.encoded]));
    const distinct = new Set(artifacts);
    expect(distinct.size).toBe(1);
    const reads = { ...publisher.counts };
    const validationVisits = Math.max(0, ...response.records.map(record => record.resources?.structuralCounters?.consumerDebtProofsValidated ?? 0));
    expect(validationVisits).toBeGreaterThanOrEqual(months);
    const basis = householdEvidenceProof(response.result.points);
    expect(basis).toBeDefined();
    const restored = restoreHouseholdForecastEvidence(structuredClone(basis), message.model);
    const selected = restored.periods.at(-1)!.period;
    const replay = replayHouseholdForecastWindow(restored, selected);
    expect(replay.periods).toHaveLength(1);
    expect(replay.periods[0]!.transactions).toHaveLength(1);
    expect(Object.keys(replay.state.d2PostedTransactions ?? {})).toHaveLength(months);
    const monthly = inspectMonthlyMoney(response.result.points.at(-1)!, message.model);
    expect(monthly).toMatchObject({ income: "0", deposited: "0", cashChange: "500", otherReceipts: "500",
      receipts: [{ label: "HELOC draw", amount: "500" }], cashUses: [] });
    publisher.withdraw("2026-01");
    expect(() => replayHouseholdForecastWindow(restored, selected)).toThrow();
    return { request: measure(message), compiler: measure(message.request.compiler),
      artifact: new TextEncoder().encode(artifacts[0]!).byteLength,
      wire: serialize(response).byteLength, readModel: serialize(response.result).byteLength,
      archive: new TextEncoder().encode(canonicalSerialize(replay.state.d2PostedTransactions)).byteLength,
      originalBytes: new TextEncoder().encode(canonicalSerialize(publisher.originals)).byteLength,
      issuerReads: reads.issuer, bankReads: reads.bank, validationVisits };
  });
  expect(Math.max(...sizes.map(value => value.request)) - Math.min(...sizes.map(value => value.request))).toBeLessThan(100);
  expect(Math.max(...sizes.map(value => value.compiler)) - Math.min(...sizes.map(value => value.compiler))).toBeLessThan(100);
  for (const key of ["artifact", "wire", "readModel", "archive", "originalBytes", "issuerReads", "bankReads", "validationVisits"] as const) {
    expect(sizes[0]![key]).toBeLessThan(sizes[1]![key]);
    expect(sizes[1]![key]).toBeLessThan(sizes[2]![key]);
    expect(sizes[2]![key]).toBeLessThan(sizes[1]![key] * 2.3);
  }
});
