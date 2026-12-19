import { readFileSync } from "node:fs";
import { fsaCashInventoryDigest, registerFsaCashRunPublisher, registerFsaCashSourceProvider } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { selectedNoElectionRun, source } from "./scenario.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import type { ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";

const path = process.env.PFM_FSA_CASH_PAYLOAD;
if (!path) throw new Error("FSA_CASH_TEST_PAYLOAD_MISSING");
const mode = process.env.PFM_FSA_CASH_SOURCE;
// Source is reconstructed independently from the fixed synthetic owner fixture,
// not decoded from a caller receipt or from portable artifact economic inputs.
const raw = source();
if (mode !== "unregistered") registerFsaCashSourceProvider({ lookup: id => mode === "missing" || id !== raw.sourceId ? undefined
  : mode === "amended" ? { ...raw, version: "amended" }
  : mode === "original_changed" ? { ...raw, original: { ...raw.original, approvalId: "changed-original" } }
  : mode === "timestamp_changed" ? { ...raw, deposit: { ...raw.deposit, knownAt: raw.original.knownAt } } : raw });
const payload = JSON.parse(readFileSync(path, "utf8"));
if (payload.message !== undefined) {
  const { inventory } = selectedNoElectionRun();
  let available = mode !== "missing";
  let changed = false;
  if (mode !== "unregistered") registerFsaCashRunPublisher("synthetic-normal-worker-inventory", {
    readInventory: id => available && id === inventory.sourceId ? changed ? { ...inventory,
      memberSelections: inventory.memberSelections!.slice(0, 1) } : inventory : undefined,
    readFrontier: id => id === inventory.sourceId ? { sourceId: id, revision: inventory.revision,
      scope: inventory.scope, status: inventory.status, digest: fsaCashInventoryDigest(inventory) } : undefined,
  });
  const message = payload.message as ForecastWorkerRequest;
  const clock = { now: () => 0 };
  const response = executeForecastWorkerRequest(message, clock);
  if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result)) {
    process.stdout.write(JSON.stringify({ rejected: true }));
  } else {
    const result = response.result;
    const point = result.points[1]!;
    const trace = point.traceRefs.find(ref => ref.replayArtifact !== undefined)!;
    const detail = executeForecastWorkerRequest({ operation: "monthly_evidence", requestId: 2, startIndex: 1,
      liabilityId: "", fingerprint: trace.traceId, points: [point], source: { model: message.model,
        basis: householdEvidenceProof(result.points)!,
        ...(result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: result.diagnosticCatalogs }) } }, clock, event => {
      if (event.outcome === "progress" && event.phase === "projected") {
        if (mode === "late_revoked") available = false;
        if (mode === "late_changed") changed = true;
      }
    });
    process.stdout.write(JSON.stringify({ cash: result.points.map(point => point.cash.amount), selected: detail.outcome,
      ...(detail.outcome === "result" ? { cashChange: detail.detail?.cashChange, income: detail.detail?.income } : {}) }));
  }
} else {
  const { artifact, selected } = payload;
  try {
    const result = replayHouseholdForecastWindow(restorePortableHouseholdReplayArtifact(artifact), selected);
    if (mode !== "available") throw new Error("Unqualified source unexpectedly restored");
    process.stdout.write(JSON.stringify({ state: canonicalSerialize(result.state), periods: canonicalSerialize(result.periods) }));
  } catch (error) {
    if (mode === "available" || (error instanceof Error && error.message === "Unqualified source unexpectedly restored")) throw error;
    process.stdout.write(JSON.stringify({ rejected: true }));
  }
}
