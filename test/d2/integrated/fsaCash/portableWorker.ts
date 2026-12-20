import { readFileSync } from "node:fs";
import { fsaCashInventoryDigest, registerFsaCashRunPublisher, registerFsaCashSourceProvider, registerFsaMedicalServiceIssuer } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { registerFsaRestrictedOriginalPublisher } from "../../../../src/simulation/d2/integration/healthShared/originals.js";
import { restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { historicalCashRun, historicalRestrictedCashRun, selectedNoElectionRun, source } from "./scenario.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import type { ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { authoritativeFsaRestrictedPlan } from "../../../../src/state/index.js";
import { forecastTransportCounters } from "../../../../src/application/performance.js";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { instant } from "../../../../src/time/index.js";

const path = process.env.PFM_FSA_CASH_PAYLOAD;
if (!path) throw new Error("FSA_CASH_TEST_PAYLOAD_MISSING");
const mode = process.env.PFM_FSA_CASH_SOURCE;
// Source is reconstructed independently from the fixed synthetic owner fixture,
// not decoded from a caller receipt or from portable artifact economic inputs.
const restrictedMonths = process.env.PFM_FSA_RESTRICTED_MONTHS;
const restricted = restrictedMonths === undefined ? undefined : historicalRestrictedCashRun(Number(restrictedMonths));
const raw = restricted?.raw ?? source();
let originalChanged = false;
let reads = 0, planReads = 0, invoiceReads = 0, inventoryReads = 0, frontierReads = 0;
if (restricted && mode !== "unregistered") {
  registerFsaRestrictedOriginalPublisher({ publisherId: restricted.publisherId, readActive: query => {
    planReads++;
    const original = [restricted.opening, restricted.reimbursement, restricted.close].find(row => row.eventId === query.eventId);
    return original && mode !== "missing_plan" ? { original, completeThrough: restricted.context.dataCutoff } : undefined;
  } });
  registerFsaMedicalServiceIssuer(restricted.invoice.issuerId, id => {
    invoiceReads++;
    return id === restricted.invoice.invoiceId && mode !== "missing_invoice" ? restricted.invoice : undefined;
  });
}
if (mode !== "unregistered") registerFsaCashSourceProvider({ lookup: id => { reads++; return mode === "missing" || id !== raw.sourceId ? undefined
  : mode === "amended" ? { ...raw, version: "amended" }
  : mode === "original_changed" || originalChanged ? { ...raw, original: { ...raw.original, approvalId: "changed-original" } }
  : mode === "timestamp_changed" ? { ...raw, deposit: { ...raw.deposit, knownAt: raw.original.knownAt } } : raw; } });
const payload = JSON.parse(readFileSync(path, "utf8"));
if (payload.message !== undefined) {
  const historical = payload.fixture === "historical_cash";
  const fixture = restricted ?? (historical ? historicalCashRun(raw) : selectedNoElectionRun(payload.months ?? 2));
  const inventory = "published" in fixture ? fixture.published : fixture.inventory;
  const publisher = restricted?.selectionPublisher ?? (historical ? "synthetic-fsa-inventory" : "synthetic-normal-worker-inventory");
  let available = mode !== "missing";
  let changed = false;
  if (mode !== "unregistered") registerFsaCashRunPublisher(publisher, {
    readInventory: id => {
      inventoryReads++;
      if (!available || id !== inventory.sourceId) return undefined;
      if (!changed) return inventory;
      if (inventory.memberSelections === undefined) return { ...inventory, sources: [] };
      return restricted ? { ...inventory, stateEvents: [] } : { ...inventory, memberSelections: inventory.memberSelections.slice(0, 1) };
    },
    readFrontier: id => { frontierReads++; return id === inventory.sourceId ? { sourceId: id, revision: inventory.revision,
      scope: inventory.scope, status: inventory.status, digest: fsaCashInventoryDigest(inventory) } : undefined; },
  });
  const message = payload.message as ForecastWorkerRequest;
  const clock = { now: () => 0 };
  const response = executeForecastWorkerRequest(message, clock);
  if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result) || !response.result.points.length) {
    process.stdout.write(JSON.stringify({ rejected: true }));
  } else {
    const result = response.result;
    const startIndex = restricted ? Math.min(1, result.points.length - 1) : result.points.length - 1;
    const point = result.points[startIndex]!;
    const trace = point.traceRefs.find(ref => ref.replayArtifact !== undefined)!;
    const detail = executeForecastWorkerRequest({ operation: "monthly_evidence", requestId: 2, startIndex,
      liabilityId: "", fingerprint: trace.traceId, points: [point], source: { model: message.model,
        basis: structuredClone(householdEvidenceProof(result.points)!),
        ...(result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: result.diagnosticCatalogs }) } }, clock, event => {
      if (event.outcome === "progress" && mode === "transient_revocation") {
        if (event.phase === "received") available = false;
        if (event.phase === "source_bound") available = true;
      }
      if (event.outcome === "progress" && event.phase === "projected") {
        if (mode === "late_revoked") available = false;
        if (mode === "late_changed") changed = true;
        if (mode === "late_original_changed") originalChanged = true;
      }
    });
    const basis = householdEvidenceProof(result.points)!;
    let restrictedProof: unknown;
    if (restricted && mode === "available") {
      const restored = restoreHouseholdForecastEvidence(structuredClone(basis), message.model);
      const replay = replayHouseholdForecastWindow(restored, { start: instant(point.periodStart), end: instant(point.periodEnd) });
      restrictedProof = { remaining: authoritativeFsaRestrictedPlan(replay.state, restricted.scope)?.balance.currentRemaining.amount.toString(),
        journal: Object.values(replay.state.d2PostedTransactions ?? {}).map(row => row.transaction.type).sort(),
        receiptCount: Object.keys(replay.state.d2SettlementReceipts ?? {}).length };
    }
    process.stdout.write(JSON.stringify({ cash: result.points.map(point => point.cash.amount), selected: detail.outcome,
      ...(restricted ? { restrictedProof, monthlyHealth: detail.outcome === "result" ? detail.detail?.health : undefined,
        measurements: { reads, planReads, invoiceReads, inventoryReads, frontierReads,
        baselineRequestBytes: Buffer.byteLength(JSON.stringify(message)), baselineResponseBytes: Buffer.byteLength(JSON.stringify(response)),
        monthlyResponseBytes: Buffer.byteLength(JSON.stringify(detail)), originalBytes: Buffer.byteLength(canonicalSerialize([restricted.raw,
          restricted.opening, restricted.reimbursement, restricted.close, restricted.invoice])), ...forecastTransportCounters(result) } } : {}),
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
