import { readFileSync, writeSync } from "node:fs";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";

let readCounts: (() => Record<string, number>) | undefined;
let frontierCounts: (() => unknown) | undefined;
// Emit only fixed phase names, timings and synthetic publisher counts, even
// if the parent must kill the process before the final response is available.
const phase = (name: string, bytes?: number) => writeSync(2, `A1_WORKER_PHASE ${JSON.stringify({ name,
  elapsedMs: Math.round(process.uptime() * 1000), ...(bytes === undefined ? {} : { bytes }), reads: readCounts?.() })}\n`);
phase("entry");

const path = process.env.PFM_A1_TEST_REQUEST_PATH;
if (path === undefined) throw new Error("Expected an A1 synthetic worker request");
const input = readFileSync(path, "utf8");
const { request, install, fixtureMonths, coldBasis, proportional }: { request: ForecastWorkerRequest | EvidenceWorkerRequest; install: boolean;
  fixtureMonths: number; coldBasis?: unknown; proportional?: boolean } = JSON.parse(input);
phase("request_parsed", Buffer.byteLength(input));
if (install) {
  const { installPensionPublishers } = await import("./pensionScenario.js");
  phase("fixture_loaded");
  // The test harness selects a fixed synthetic source independently of the
  // transported proof. Its claims, archive and digests cannot author sources.
  // Exact full-book byte metering belongs to the separate growth witness.
  // Keep read counts here without serializing the original inventory again
  // inside every publisher callback on this latency-sensitive worker path.
  const publishers = installPensionPublishers({ months: [fixtureMonths], measurePayloadBytes: proportional === true, proportional: proportional === true });
  readCounts = publishers.readCounts;
  frontierCounts = publishers.indexed?.snapshot;
  phase("publishers_installed");
}
const port = globalThis as unknown as { onmessage: (event: { data: ForecastWorkerRequest | EvidenceWorkerRequest }) => void; postMessage: (data: unknown) => void };
port.postMessage = data => {
  const event = data as EvidenceWorkerResponse;
  if (event.outcome === "progress") { phase(event.phase); return; }
  phase("response_ready");
  const encoded = JSON.stringify(data);
  phase("response_encoded", Buffer.byteLength(encoded));
  process.stdout.write(encoded);
};
if (coldBasis === undefined) {
  await import("../../../../ui/forecast/household.worker.js");
  phase("worker_loaded");
  port.onmessage({ data: request });
} else {
  const { restoreHouseholdForecastEvidence } = await import("../../../../src/application/householdProjection.js");
  const { replayHouseholdForecastWindow } = await import("../../../../src/simulation/householdExecution.js");
  phase("restore_loaded");
  try {
    const restored = restoreHouseholdForecastEvidence(coldBasis, "model" in request ? request.model : request.source?.model);
    const period = restored.periods.at(-1)!.period;
    phase("basis_restored");
    const replay = replayHouseholdForecastWindow(restored, period);
    const last = replay.periods[0]!;
    port.postMessage({ cash: last.cash.amount.toString(), income: last.statements.income.amount.toString(),
      pensionTransactions: last.transactions.filter(tx => tx.type === "pension_income").length,
      ...(frontierCounts === undefined ? {} : { frontierCounts: frontierCounts() }) });
  } catch { port.postMessage({ rejected: true }); }
}
phase("finished");
