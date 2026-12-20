import { readFileSync } from "node:fs";
import { installPensionPublishers } from "./pensionScenario.js";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import type { EvidenceWorkerRequest, ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";

const path = process.env.PFM_A1_TEST_REQUEST_PATH;
if (path === undefined) throw new Error("Expected an A1 synthetic worker request");
const { request, install, coldBasis }: { request: ForecastWorkerRequest | EvidenceWorkerRequest; install: boolean; coldBasis?: unknown } = JSON.parse(readFileSync(path, "utf8"));
if (install) installPensionPublishers();
const port = globalThis as unknown as { onmessage: (event: { data: ForecastWorkerRequest | EvidenceWorkerRequest }) => void; postMessage: (data: unknown) => void };
port.postMessage = data => { if ((data as { outcome?: string }).outcome !== "progress") process.stdout.write(JSON.stringify(data)); };
if (coldBasis === undefined) {
  await import("../../../../ui/forecast/household.worker.js");
  port.onmessage({ data: request });
} else {
  try {
    const restored = restoreHouseholdForecastEvidence(coldBasis, "model" in request ? request.model : request.source?.model);
    const period = restored.periods.at(-1)!.period;
    const replay = replayHouseholdForecastWindow(restored, period);
    const last = replay.periods[0]!;
    port.postMessage({ cash: last.cash.amount.toString(), income: last.statements.income.amount.toString(),
      pensionTransactions: last.transactions.filter(tx => tx.type === "pension_income").length });
  } catch { port.postMessage({ rejected: true }); }
}
