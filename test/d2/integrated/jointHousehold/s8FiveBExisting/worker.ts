import { readFileSync } from "node:fs";
import { uuid } from "../../medicareBank/scenario.js";
import { scenario } from "./scenario.js";
import { healthCase } from "./health.js";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerRequest, ForecastWorkerResponse } from "../../../../../ui/forecast/protocol.js";

// Only the synthetic cohort name and observation mode enter the source root.
// Posted transactions, BANK rights and source books are authored in this
// process before any transported request or replay artifact is parsed.
export const workerKey = "fresh-cedar";
export const workerIdentity = uuid(8780);
export const debtWorkerIdentity = uuid(8781);
export interface WorkerInput {
  readonly mode: "available" | "unregistered" | "withdraw_after_projection" | "withdraw_pension_history_after_projection";
  readonly cohort?: "debt" | "health";
  readonly request: ForecastWorkerRequest | EvidenceWorkerRequest;
}

if (process.argv[2] && process.env.PFM_CEDAR_TEST_WORKER === "1") {
  const install = process.argv[3] !== "unregistered";
  const debt = process.argv[4] === "debt";
  const health = install && process.argv[4] === "health" ? healthCase("elected", 2, "fresh") : undefined;
  const fixture = !install ? undefined : health ?? (debt
    ? scenario("fresh-cedar-debt", debtWorkerIdentity, { measure: true, months: 2, debt: "funded", ssa: false })
    : scenario(workerKey, workerIdentity, { measure: true }));
  const { mode, request }: WorkerInput = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const phases: string[] = [];
  const port = globalThis as unknown as {
    onmessage: (event: { data: WorkerInput["request"] }) => void;
    postMessage: (response: ForecastWorkerResponse | EvidenceWorkerResponse) => void;
  };
  port.postMessage = response => {
    if (response.outcome === "progress") {
      phases.push(response.phase);
      if (response.phase === "projected" && mode === "withdraw_after_projection") {
        if (health !== undefined) health.health.control.clinicWithdrawn = true;
        else fixture!.treasury!.control.eeWithdrawn = true;
      }
      if (response.phase === "projected" && mode === "withdraw_pension_history_after_projection") {
        fixture!.pension.control.missing = "history";
      }
      return;
    }
    const wire = JSON.stringify(response);
    process.stdout.write(JSON.stringify({ response, phases, responseBytes: Buffer.byteLength(wire),
      observations: fixture?.work.snapshot() ?? {},
    }));
  };
  await import("../../../../../ui/forecast/household.worker.js");
  port.onmessage({ data: request });
}
