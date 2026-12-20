import { readFileSync } from "node:fs";
import { fixture, scope, position, credit } from "./payrollFixture.js";
import { bank } from "../../health/premiums/payrollBinding/fixtures.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { authoritativeFsaRestrictedPlan } from "../../../../src/state/index.js";
import { instant } from "../../../../src/time/index.js";
import { forecastTransportCounters } from "../../../../src/application/performance.js";
import { domainId } from "../../../../src/identity/index.js";
import type { EvidenceWorkerResponse, ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";

const path = process.env.PFM_HEALTH_PAYROLL_PAYLOAD;
if (!path) throw new Error("Missing synthetic payroll worker payload");
const months = Number(process.env.PFM_HEALTH_PAYROLL_MONTHS);
const mode = process.env.PFM_HEALTH_PAYROLL_MODE;
const started = performance.now();
// Install publisher originals before reading the incoming model or request.
const sources = mode === "unregistered" ? undefined : fixture(process.env.PFM_HEALTH_PAYROLL_PUBLISHER!, true, { forwardMonths: months, measureSourceWork: true });
if (mode === "missing") sources?.revokePremium();
if (mode === "wrong_job") sources?.amendWage({ employmentId: "wrong-job" });
if (mode === "wrong_member") sources?.amendWage({ personId: domainId("person", "43910000-0000-4000-8000-000000000099") });
if (mode === "wrong_bank") sources?.amendWage({ bankAccountId: domainId("account", "43910000-0000-4000-8000-000000000099") });
if (mode === "terminated") sources?.amendWage({ effectiveUntil: instant("2026-01-01T00:00:00.000Z") });
const message = JSON.parse(readFileSync(path, "utf8")) as ForecastWorkerRequest;
if (message.operation !== "baseline_forecast") throw new Error("Expected baseline forecast");
const clock = { now: () => 0 };
const timingMs: Record<string, number> = { setup: performance.now() - started };
const sourcePhases: Record<string, unknown> = {};
const startBaseline = performance.now();
const response = executeForecastWorkerRequest(message, clock);
timingMs.baseline = performance.now() - startBaseline;
sourcePhases.baseline = { ...sources?.sourceWork(), ...sources?.producerWork() };
if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result) || !response.result.points.length) {
  process.stdout.write(JSON.stringify({ rejected: true, timingMs, sourcePhases }));
} else {
  const result = response.result;
  const point = result.points[0]!;
  const trace = point.traceRefs.find(row => row.replayArtifact !== undefined)!;
  const basis = householdEvidenceProof(result.points)!;
  const attachedProofs = result.points.flatMap(point => point.traceRefs.flatMap(ref => ref.replayArtifact === undefined ? [] :
    [(ref.replayArtifact as { basis?: unknown }).basis]));
  if (!attachedProofs.length || attachedProofs.some(proof => proof !== basis)) throw new Error("Worker replay proofs do not share the canonical basis");
  const clonedProofs = structuredClone(attachedProofs);
  if (clonedProofs.some(proof => proof !== clonedProofs[0])) throw new Error("Structured clone lost shared proof identity");
  const monthlyRequest = { operation: "monthly_evidence" as const, requestId: 2, startIndex: 0, liabilityId: "", fingerprint: trace.traceId,
    points: [point], source: { model: message.model, basis: structuredClone(basis),
      ...(result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: result.diagnosticCatalogs }) } };
  let revokedAtProjection = false;
  let projected = false;
  let changedAtReceipt = false;
  let changedAtBinding = false;
  let changedAtRestore = false;
  let changedAtDelivery = false;
  const progressWork: { phase: string; elapsedMs: number; source: Record<string, number> }[] = [];
  const startSelected = performance.now();
  const portable = mode === "portable" || mode === "bank_portable";
  const observesProgress = ["progress", "early_changed", "bound_changed", "restored_changed", "late_revoked",
    "bank_late_revoked", "premium_same_revision", "final_changed"].includes(mode ?? "");
  const selected = portable ? undefined : executeForecastWorkerRequest(monthlyRequest, { now: () => {
    if (projected && mode === "final_changed" && !changedAtDelivery) {
      sources?.amendWage({ employmentId: "different-job-at-delivery" });
      changedAtDelivery = true;
    }
    return 0;
  } }, observesProgress ? (event: EvidenceWorkerResponse) => {
    if (event.outcome !== "progress") return;
    progressWork.push({ phase: event.phase, elapsedMs: performance.now() - startSelected,
      source: sources?.sourceCounters() ?? {} });
    if (mode === "early_changed" && event.phase === "received") {
      sources?.amendWage({ employmentId: "different-job-at-receipt" });
      changedAtReceipt = true;
    }
    // A transient change must fail even if a later callback would undo it.
    if (mode === "early_changed" && event.phase === "source_bound") sources?.amendWage({});
    if (mode === "bound_changed" && event.phase === "source_bound") {
      sources?.amendWage({ employmentId: "different-job-at-binding" });
      changedAtBinding = true;
    }
    if (mode === "restored_changed" && event.phase === "restored") {
      const opening = sources!.compactDocuments.get("open")!;
      sources!.reviseCompact("open", { ...opening, original: { ...opening.original,
        publishedAt: instant("2025-11-30T00:00:00.000Z") } });
      changedAtRestore = true;
    }
    if (event.phase === "projected") projected = true;
    if (projected && mode === "late_revoked") {
      sources?.revokePremium();
      revokedAtProjection = true;
    }
    if (projected && mode === "bank_late_revoked") {
      sources?.changeBank("revoked");
      revokedAtProjection = true;
    }
    if (mode === "premium_same_revision" && event.phase === "source_bound") {
      sources?.amendPremium({ expenseId: domainId("expense", "43910000-0000-4000-8000-000000000098") });
      changedAtBinding = true;
    }
    if (mode === "premium_same_revision" && event.phase === "restore_started") sources?.amendPremium({});
  } : undefined);
  timingMs.selected = performance.now() - startSelected;
  sourcePhases.progress = progressWork;
  sourcePhases.selected = { ...sources?.sourceWork(), ...sources?.producerWork() };
  let restoredProof: unknown;
  let newSelectionRejected = false;
  const assertRevokedSelection = () => {
    const newSelection = executeForecastWorkerRequest({ ...monthlyRequest, requestId: 3,
      source: { ...monthlyRequest.source, basis: structuredClone(basis) } }, clock);
    if (newSelection.outcome !== "error" || newSelection.sourceIdentityMatched !== false)
      throw new Error("A new selection reused authority after the publisher revoked its original");
    newSelectionRejected = true;
  };
  if (mode === "reselect") {
    if (selected?.outcome !== "result" || !selected.sourceIdentityMatched) throw new Error("Expected valid original selection");
    sources?.revokePremium();
    assertRevokedSelection();
  }
  // The one-month ordinary selection also exercises a complete cold replay in
  // the same process. Longer horizons have their own independent portable
  // cases, including warm and withdrawn-source negatives.
  if (portable || mode === "available" && months === 1) {
    const startRestore = performance.now();
    const transported = structuredClone(basis);
    const restored = restoreHouseholdForecastEvidence(transported, message.model);
    const replay = replayHouseholdForecastWindow(restored, { start: instant(point.periodStart), end: instant(point.periodEnd) });
    const restricted = authoritativeFsaRestrictedPlan(replay.state, scope)?.balance;
    const payroll = replay.periods.flatMap(period => period.transactions).filter(tx => tx.type === "payroll_income");
    const history = Object.values(replay.state.fsaRestrictedEvents ?? {}).sort((a, b) => a.ordinal - b.ordinal);
    restoredProof = { cash: replay.state.accounts[bank]?.cash.amount.toString(), remaining: restricted?.currentRemaining.amount.toString(),
      employeeFunded: restricted?.employeeFunded.amount.toString(), employerFunded: restricted?.employerFunded.amount.toString(),
      transactions: replay.periods.flatMap(period => period.transactions).map(tx => tx.type),
      payroll: payroll.map(tx => ({ date: tx.date, gross: tx.legs.find(leg => leg.type === "income")?.amount.amount.toString(),
        expenses: tx.legs.filter(leg => leg.type === "expense").map(leg => leg.amount.amount.toString()).sort(),
        contribution: tx.legs.find(leg => leg.type === "asset" && leg.entityId === position)?.amount.amount.toString(),
        withholding: tx.legs.find(leg => leg.type === "asset" && leg.entityId === credit.creditPositionId)?.amount.amount.toString() })),
      history: history.map(event => [event.effect.kind, event.context.eventAt, event.predecessor]),
      medicalSettlementCount: Object.keys(replay.state.d2SettlementReceipts ?? {}).length };
    timingMs.coldRestoreAndReplay = performance.now() - startRestore;
    sourcePhases.coldRestoreAndReplay = { ...sources?.sourceWork(), ...sources?.producerWork() };
    if (portable) {
      const startWarm = performance.now();
      if (restoreHouseholdForecastEvidence(transported, message.model) !== restored) throw new Error("Warm proof was not retained");
      timingMs.warmRestore = performance.now() - startWarm;
      sourcePhases.warmRestore = { ...sources?.sourceWork(), ...sources?.producerWork() };
      const startRevoked = performance.now();
      if (mode === "bank_portable") sources?.changeBank("wrong_direction");
      else sources?.revokePremium();
      let warmRejected = false;
      try { replayHouseholdForecastWindow(restored, { start: instant(point.periodStart), end: instant(point.periodEnd) }); }
      catch { warmRejected = true; }
      if (!warmRejected) throw new Error("Revoked original unexpectedly replayed");
      try {
        restoreHouseholdForecastEvidence(structuredClone(basis), message.model);
        throw new Error("Revoked original unexpectedly restored");
      } catch (error) {
        if (error instanceof Error && error.message === "Revoked original unexpectedly restored") throw error;
      }
      assertRevokedSelection();
      timingMs.revokedWarmAndCold = performance.now() - startRevoked;
      sourcePhases.revokedWarmAndCold = { ...sources?.sourceWork(), ...sources?.producerWork() };
    }
  }
  const startMeasurements = performance.now();
  const measurements = { ...sources?.sourceWork(), ...sources?.producerWork(),
      baselineRequestBytes: Buffer.byteLength(JSON.stringify(message)), baselineResponseBytes: Buffer.byteLength(JSON.stringify(response)),
      monthlyRequestBytes: Buffer.byteLength(JSON.stringify(monthlyRequest)), monthlyResponseBytes: selected === undefined ? 0 : Buffer.byteLength(JSON.stringify(selected)),
      ...forecastTransportCounters(result) };
  timingMs.serialization = performance.now() - startMeasurements;
  process.stdout.write(JSON.stringify({ cash: result.points.map(point => point.cash.amount), selected: selected?.outcome,
    sourceIdentityMatched: selected?.sourceIdentityMatched, revokedAtProjection, changedAtReceipt, changedAtBinding, changedAtRestore,
    changedAtDelivery, projected, restoredProof, newSelectionRejected,
    selectedError: selected?.outcome === "error" ? selected.error : undefined,
    monthly: selected?.outcome === "result" ? selected.detail : undefined, measurements, timingMs, sourcePhases }));
}
