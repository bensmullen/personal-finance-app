import { readFileSync } from "node:fs";
import type { ForecastWorkerRequest } from "../../../../src/application/interactiveForecast.js";
import { installWorkerPublishers } from "./workerFixture.js";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";

const input = process.env.PFM_B1_TEST_REQUEST_PATH;
if (input === undefined) throw new Error("Expected a fresh-worker fixture request");
const { request, install, coldBasis }: { request: ForecastWorkerRequest; install: boolean; coldBasis?: unknown } = JSON.parse(readFileSync(input, "utf8"));
if (install) installWorkerPublishers();
const port = globalThis as unknown as { onmessage: (event: { data: ForecastWorkerRequest }) => void; postMessage: (data: unknown) => void };
port.postMessage = data => process.stdout.write(JSON.stringify(data));
if (coldBasis === undefined) {
  await import("../../../../ui/forecast/household.worker.js");
  port.onmessage({ data: request });
} else {
  try {
    const cold = restoreHouseholdForecastEvidence(coldBasis, request.model);
    const detail = replayHouseholdForecastWindow(cold, cold.periods[0]!.period);
    const period = detail.periods[0]!;
    port.postMessage({ cash: period.cash.amount.toString(), financing: period.statements.financingCashFlow.amount.toString(),
      transactions: period.transactions.map(tx => tx.id) });
  } catch {
    port.postMessage({ rejected: true });
  }
}
