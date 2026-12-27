import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { uuid } from "../../medicareBank/scenario.js";
import { scenario } from "./scenario.js";
import { healthCase } from "./health.js";
import type { SourceWork } from "./household.js";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerRequest, ForecastWorkerResponse } from "../../../../../ui/forecast/protocol.js";

// Only the synthetic cohort name and observation mode enter the source root.
// Posted transactions, BANK rights and source books are authored in this
// process before any transported request or replay artifact is parsed.
export const workerKey = "fresh-cedar";
export const workerIdentity = uuid(8780);
export const debtWorkerIdentity = uuid(8781);
export const currentEeWorkerKey = "fresh-cedar-ee-current";
export interface WorkerInput {
  readonly mode: "available" | "unregistered" | "withdraw_after_projection" | "withdraw_pension_history_after_projection" |
    "withdraw_premium_after_projection" | "withdraw_before_request";
  readonly cohort?: "debt" | "health" | "health_no_election" | "ee_current" | "combined" | "combined_premium" | `growth-${1 | 12 | 24}`;
  readonly request: ForecastWorkerRequest | EvidenceWorkerRequest;
}

export function fresh(input: WorkerInput, timeout = 8_000) {
  const directory = mkdtempSync(join(tmpdir(), "pfm-cedar-worker-"));
  try {
    const path = join(directory, "input.json");
    const wire = JSON.stringify(input);
    writeFileSync(path, wire, { mode: 0o600 });
    const child = spawnSync(process.execPath, [
      fileURLToPath(new URL("../../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL("./worker.ts", import.meta.url)), path, input.mode, input.cohort ?? "benefits",
    ], { encoding: "utf8", timeout, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PFM_CEDAR_TEST_WORKER: "1", PFM_MIXED_MEDICARE_PAYLOAD: "1" } });
    if (child.status !== 0)
      throw new Error(`Cedar worker exit ${child.status}: ${child.error?.message ?? ""}\n${child.stderr.slice(-4096)}`);
    const output: { response: ForecastWorkerResponse | EvidenceWorkerResponse; phases: string[]; responseBytes: number;
      observations: Record<string, SourceWork>;
      projected?: Extract<EvidenceWorkerResponse, { outcome: "progress" }>;
      healthReads?: { inventory: number; frontier: number } } = JSON.parse(child.stdout);
    return { ...output, requestBytes: Buffer.byteLength(wire) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[2] && process.env.PFM_CEDAR_TEST_WORKER === "1") {
  const install = process.argv[3] !== "unregistered";
  const cohort = process.argv[4];
  const growthMonths = Number(cohort?.match(/^growth-(1|12|24)$/)?.[1]);
  const health = !install ? undefined : cohort === "combined"
    ? healthCase("elected", 2, "combined", "benefits_debt_treasury")
    : cohort === "combined_premium" ? healthCase("elected", 2, "combined-premium", "benefits_debt_treasury_premium")
      : cohort === "health" || cohort === "health_no_election"
      ? healthCase(cohort === "health" ? "elected" : "no_election", 2, "fresh") : undefined;
  const fixture = !install ? undefined : health ?? (growthMonths > 0
    ? scenario(`growth-${growthMonths}`, uuid(8790 + growthMonths), { months: growthMonths, ssa: false, treasury: false, measure: true })
    : cohort === "debt"
    ? scenario("fresh-cedar-debt", debtWorkerIdentity, { measure: true, months: 2, debt: "funded", ssa: false })
    : cohort === "ee_current" ? scenario(currentEeWorkerKey, workerIdentity, { measure: true, currentElection: true })
      : scenario(workerKey, workerIdentity, { measure: true }));
  const { mode, request }: WorkerInput = JSON.parse(readFileSync(process.argv[2], "utf8"));
  if (mode === "withdraw_before_request" && health !== undefined) health.health.control.inventoryWithdrawn = true;
  const phases: string[] = [];
  let projected: Extract<EvidenceWorkerResponse, { outcome: "progress" }> | undefined;
  const port = globalThis as unknown as {
    onmessage: (event: { data: WorkerInput["request"] }) => void;
    postMessage: (response: ForecastWorkerResponse | EvidenceWorkerResponse) => void;
  };
  port.postMessage = response => {
    if (response.outcome === "progress") {
      phases.push(response.phase);
      if (response.phase === "projected") projected = response;
      if (response.phase === "projected" && mode === "withdraw_after_projection") {
        if (cohort === "health_no_election") health!.health.control.inventoryWithdrawn = true;
        else if (health !== undefined) health.health.control.clinicWithdrawn = true;
        else fixture!.treasury!.control.eeWithdrawn = true;
      }
      if (response.phase === "projected" && mode === "withdraw_pension_history_after_projection") {
        fixture!.pension.reviseHistory("withdrawn");
      }
      if (response.phase === "projected" && mode === "withdraw_premium_after_projection") {
        health!.premium!.control.withdrawn = true;
      }
      return;
    }
    const wire = JSON.stringify(response);
    process.stdout.write(JSON.stringify({ response, phases, projected, responseBytes: Buffer.byteLength(wire),
      ...(health === undefined ? {} : { healthReads: {
        inventory: health.health.control.inventoryReads, frontier: health.health.control.frontierReads,
      } }),
      observations: fixture?.work.snapshot() ?? {},
    }));
  };
  await import("../../../../../ui/forecast/household.worker.js");
  port.onmessage({ data: request });
}
