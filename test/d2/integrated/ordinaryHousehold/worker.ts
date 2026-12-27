import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerRequest, ForecastWorkerResponse } from "../../../../ui/forecast/protocol.js";
import { installCombinedSession } from "./combinedSession.js";
import { installMixedCombinedSession } from "./mixedCombinedSession.js";
import { installMedicareSession } from "./medicareSession.js";

type Mode = "available" | "unregistered" | "withdraw" | "withdraw-directory";
type Cohort = "medicare" | "combined" | "mixed-lifecycle";
export function inFreshWorker(cohort: Cohort, mode: Mode, request: ForecastWorkerRequest | EvidenceWorkerRequest) {
  const directory = mkdtempSync(join(tmpdir(), "pfm-ordinary-worker-"));
  try {
    const payload = join(directory, "request.json");
    writeFileSync(payload, JSON.stringify(request), { mode: 0o600 });
    const child = spawnSync(process.execPath, [
      fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL("./worker.ts", import.meta.url)), cohort, mode, payload,
    ], { encoding: "utf8", timeout: 20_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PFM_ORDINARY_TEST_WORKER: "1", PFM_MIXED_MEDICARE_PAYLOAD: "1" } });
    if (child.status !== 0) throw new Error(`Fresh household worker ${child.status}: ${child.error?.message ?? ""}\n${child.stderr.slice(-4096)}`);
    return JSON.parse(child.stdout) as {
      readonly response: ForecastWorkerResponse | EvidenceWorkerResponse;
      readonly phases: readonly string[];
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.env.PFM_ORDINARY_TEST_WORKER === "1") {
  const cohort = process.argv[2] as Cohort;
  const mode = process.argv[3] as Mode;
  let withdraw: (() => void) | undefined;
  const install = () => {
    if (cohort === "medicare") {
      const { runs, directory } = installMedicareSession();
      // Observe the removal of the last month, which has no cash and no
      // election. A terminal replay still depends on its original.
      withdraw = mode === "withdraw-directory"
        ? () => { directory.available = false; }
        : () => { runs[1]!.months.at(-1)!.publishers.controls.route = () => undefined; };
    } else if (cohort === "mixed-lifecycle") {
      const { premium } = installMixedCombinedSession(true);
      withdraw = () => { premium.control.withdrawn = true; };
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
      if ((mode === "withdraw" || mode === "withdraw-directory") && response.phase === "projected") withdraw?.();
    } else {
      process.stdout.write(JSON.stringify({ response, phases }));
    }
  };
  // Installed publishers have never seen the consumer's payload.
  if (mode !== "unregistered") install();
  await import("../../../../ui/forecast/household.worker.js");
  port.onmessage({ data: JSON.parse(readFileSync(process.argv[4]!, "utf8")) });
}
