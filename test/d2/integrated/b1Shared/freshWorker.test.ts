import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { instant } from "../../../../src/time/index.js";
import { installWorkerPublishers, workerRequest } from "./workerFixture.js";

it("requires out-of-band publishers on the production handler in a fresh process", () => {
  const request = workerRequest();
  const execute = (install: boolean, coldBasis?: unknown) => {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL("./freshWorker.ts", import.meta.url))], { input: JSON.stringify({ request, install, coldBasis }), encoding: "utf8" });
    expect(child.status, child.stderr).toBe(0);
    return JSON.parse(child.stdout);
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
    installWorkerPublishers(compiler.consumerDebtSources![0]!, message.request.runIdentity, instant(`${compiler.simulationEnd}T00:00:00.000Z`));
    const response = executeForecastWorkerRequest(message, { now: () => 0 });
    if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Expected a worker forecast with committed periods");
    expect(response.result.points).toHaveLength(months);
    expect(response.result.points.every(point => point.liabilities.amount === "500")).toBe(true);
    const artifacts = response.result.points.flatMap(point => point.traceRefs.flatMap(ref => ref.replayArtifact === undefined ? []
      : [(ref.replayArtifact as { basis: { encoded: string } }).basis.encoded]));
    const distinct = new Set(artifacts);
    expect(distinct.size).toBe(1);
    return { request: measure(message), artifact: new TextEncoder().encode(artifacts[0]!).byteLength,
      summary: measure(response.result.points.map(point => ({ ...point, traceRefs: point.traceRefs.map(({ replayArtifact: _basis, ...ref }) => ref) }))) };
  });
  expect(Math.max(...sizes.map(value => value.request)) - Math.min(...sizes.map(value => value.request))).toBeLessThan(100);
  for (const key of ["artifact", "summary"] as const) {
    expect(sizes[0]![key]).toBeLessThan(sizes[1]![key]);
    expect(sizes[1]![key]).toBeLessThan(sizes[2]![key]);
    expect(sizes[2]![key]).toBeLessThan(sizes[1]![key] * 2.3);
  }
});
