import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerRequest, ForecastWorkerResponse } from "../../../../ui/forecast/protocol.js";
import { installCombinedSession } from "./combinedSession.js";
import { installMedicareSession } from "./medicareSession.js";

type Mode = "available" | "unregistered" | "withdraw";
type Cohort = "medicare" | "combined";
export function inFreshWorker(cohort: Cohort, mode: Mode, request: ForecastWorkerRequest | EvidenceWorkerRequest) {
  const child = spawnSync(process.execPath, [
    fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
    fileURLToPath(new URL("./worker.ts", import.meta.url)), cohort, mode,
  ], { input: JSON.stringify(request), encoding: "utf8", timeout: 20_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, PFM_ORDINARY_TEST_WORKER: "1", PFM_MIXED_MEDICARE_PAYLOAD: "1" } });
  if (child.status !== 0) throw new Error(`Fresh household worker ${child.status}: ${child.error?.message ?? ""}\n${child.stderr.slice(-4096)}`);
  return JSON.parse(child.stdout) as {
    readonly response: ForecastWorkerResponse | EvidenceWorkerResponse;
    readonly phases: readonly string[];
  };
}

if (process.env.PFM_ORDINARY_TEST_WORKER === "1") {
  const cohort = process.argv[2] as Cohort;
  const mode = process.argv[3] as Mode;
  let withdraw: (() => void) | undefined;
  const install = () => {
    if (cohort === "medicare") {
      const { runs } = installMedicareSession();
      // Observe the removal of the last month, which has no cash and no
      // election. A terminal replay still depends on its original.
      withdraw = () => { runs[1]!.months.at(-1)!.publishers.controls.route = () => undefined; };
    } else {
      const { premium } = installCombinedSession();
      withdraw = () => { premium!.control.withdrawn = true; };
    }
  };
  const phases: string[] = [];
  const port = globalThis as unknown as {
    onmessage(event: { data: ForecastWorkerRequest | EvidenceWorkerRequest }): void;
    postMessage(response: ForecastWorkerResponse | EvidenceWorkerResponse): void;
  };
  port.postMessage = response => {
      if (response.outcome === "progress") {
        phases.push(response.phase);
        if (mode === "withdraw" && response.phase === "projected") withdraw?.();
      } else {
        process.stdout.write(JSON.stringify({ response, phases }));
      }
  };
  // Installed publishers have never seen the consumer's payload.
  if (mode !== "unregistered") install();
  await import("../../../../ui/forecast/household.worker.js");
  port.onmessage({ data: JSON.parse(readFileSync(0, "utf8")) });
}
