import { executeForecastWorkerRequest as calculate } from "../../src/application/interactiveForecast.js";
import { inspectMonthlyMoney } from "../../src/application/monthlyMoney.js";
import { householdEvidenceProof, inspectSelectedMortgageWindow, type HouseholdEvidenceMeasurements, type HouseholdEvidenceProof,
  type ReplayRestoreMeasurement } from "../../src/application/mortgageChartData.js";
import { observePersonalForecastSources, runPersonalForecast } from "../../src/application/personalMvp.js";
import type { PerformanceClock } from "../../src/application/performance.js";
import { sampledJsHeapBytes } from "../../src/application/performance.js";
import { restoreHouseholdForecastEvidence } from "../../src/application/householdProjection.js";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerRequest, ForecastWorkerResponse, StandaloneWorkerRequest, StandaloneWorkerResponse } from "./protocol.js";

type TransportedSource = NonNullable<EvidenceWorkerRequest["source"]>;
let source: { readonly basis: HouseholdEvidenceProof; readonly model: TransportedSource["model"];
  readonly diagnosticCatalogs: TransportedSource["diagnosticCatalogs"]; readonly assertProof: () => void } | undefined;
let generatedBasis: HouseholdEvidenceProof | undefined;
let generatedSourceBasis: HouseholdEvidenceProof | undefined;

/** Restore/checkpoint validation and financial replay stay off the UI thread.
 * The worker owns only one source and returns small exact read models. */
export function executeForecastWorkerRequest(message: ForecastWorkerRequest, clock: PerformanceClock): ForecastWorkerResponse;
export function executeForecastWorkerRequest(message: EvidenceWorkerRequest, clock: PerformanceClock, progress?: (response: EvidenceWorkerResponse) => void): EvidenceWorkerResponse;
export function executeForecastWorkerRequest(message: StandaloneWorkerRequest, clock: PerformanceClock): StandaloneWorkerResponse;
export function executeForecastWorkerRequest(message: ForecastWorkerRequest | EvidenceWorkerRequest | StandaloneWorkerRequest, clock: PerformanceClock,
  progress?: (response: EvidenceWorkerResponse) => void): ForecastWorkerResponse | EvidenceWorkerResponse | StandaloneWorkerResponse;
export function executeForecastWorkerRequest(message: ForecastWorkerRequest | EvidenceWorkerRequest | StandaloneWorkerRequest, clock: PerformanceClock,
  progress?: (response: EvidenceWorkerResponse) => void): ForecastWorkerResponse | EvidenceWorkerResponse | StandaloneWorkerResponse {
  if (message.operation === "baseline_forecast" || message.operation === "scenario_comparison" || message.operation === "major_asset_debt_comparison") {
    source = undefined;
    generatedBasis = undefined;
    generatedSourceBasis = undefined;
    const response = calculate(message, clock);
    if (message.operation === "baseline_forecast" && response.outcome === "result" && "points" in response.result) {
      generatedBasis = householdEvidenceProof(response.result.points);
      if (response.result.requiresConsumerDebtObservation || response.result.requiresHealthSourceObservation || response.result.requiresBenefitSourceObservation ||
          response.result.requiresFixedIncomeSourceObservation || response.result.requiresRetirementCashSourceObservation) generatedSourceBasis = generatedBasis;
    }
    return response;
  }
  if (message.operation === "standalone_forecast") {
    const boundary = { operation: message.operation, requestId: message.requestId };
    try {
      const start = clock.now();
      const result = runPersonalForecast(message.model, message.request);
      const durationMs = clock.now() - start;
      observePersonalForecastSources(result);
      return { ...boundary, outcome: "result", result, durationMs };
    } catch { return { ...boundary, outcome: "error", error: "Standalone execution failed. Run the forecast again to retry." }; }
  }
  const boundary = { operation: message.operation, requestId: message.requestId, fingerprint: message.fingerprint, startIndex: message.startIndex, liabilityId: message.liabilityId };
  const now = () => { try { return clock.now(); } catch { return undefined; } };
  let started: number | undefined;
  const timing = () => { const end = now(); return started !== undefined && end !== undefined && Number.isFinite(end - started) && end >= started ? { durationMs: end - started } : {}; };
  let ownership: NonNullable<EvidenceWorkerResponse["ownership"]> = "missing_source";
  let sourceIdentityMatched = false;
  let verification: EvidenceWorkerResponse["verification"];
  let boundSource: typeof source;
  let reobserveProgress: (() => void) | undefined;
  let sourceObservationFailed = false;
  const reobserve = () => {
    if (sourceObservationFailed) throw new Error("Selected source qualification failed during progress");
    try {
      boundSource?.assertProof();
      reobserveProgress?.();
      boundSource?.assertProof();
    }
    catch (error) { sourceObservationFailed = true; throw error; }
  };
  const report = (phase: Extract<EvidenceWorkerResponse, { outcome: "progress" }>["phase"], measurements?: EvidenceWorkerResponse["measurements"]) => {
    if (!progress) return;
    const heap = sampledJsHeapBytes();
    const event = { ...boundary, outcome: "progress" as const, phase, ownership, sourceIdentityMatched,
      ...(verification ? { verification } : {}), ...(heap === undefined ? {} : { workerHeapBytes: heap }),
      ...(measurements ? { measurements } : {}), ...timing() };
    reobserve();
    try { progress(event); }
    catch { /* Telemetry cannot change evidence execution. */ }
    reobserve();
  };
  try {
    // Bind the bounded request and the actual retained or transported source
    // before the first clock or progress callback can reenter the worker.
    const { points, source: offeredSource } = message;
    if (!points.length || points.length > (boundary.operation === "monthly_evidence" ? 1 : 12))
      throw new Error("Selected forecast period is unavailable.");
    const request = { ...boundary, points: structuredClone(points.map(point => ({ ...point, traceRefs: point.traceRefs.map(ref => {
      if (ref.replayArtifact === undefined) return ref;
      const { start, end } = ref.replayArtifact as { start: string; end: string };
      return { ...ref, replayArtifact: { start, end } };
    }) }))) };
    const retainedBasis = generatedBasis;
    boundSource = source;
    const transportedBasis = offeredSource?.basis;
    if (offeredSource) {
      const basis = transportedBasis ?? retainedBasis;
      if (!basis) throw new Error("Missing original proof");
      const { version, encoded, integrity } = basis;
      const assertProof = () => {
        if (basis.version !== version || basis.encoded !== encoded || basis.integrity !== integrity)
          throw new Error("Evidence proof changed during the request");
      };
      const { model, diagnosticCatalogs } = offeredSource;
      const catalogs = diagnosticCatalogs && { source: { ...diagnosticCatalogs.source },
        entries: diagnosticCatalogs.entries.map(entry => ({ ...entry })) };
      boundSource = source = { basis, assertProof, model: structuredClone(model), diagnosticCatalogs: catalogs };
    }
    // A real worker message crosses a structured-clone boundary. Match the
    // complete immutable wire proof, including its integrity and version,
    // rather than requiring object identity with this worker's last output.
    const guardReceipt = boundSource !== undefined && generatedSourceBasis !== undefined &&
        boundSource.basis.version === generatedSourceBasis.version && boundSource.basis.encoded === generatedSourceBasis.encoded &&
        boundSource.basis.integrity === generatedSourceBasis.integrity;
    // A fresh worker has no generated basis to identify a model-owned source.
    // Hold its initial progress notifications until independently restoring the
    // transported model and discovering whether an active source guard exists.
    const deferReceipt = guardReceipt || boundSource?.model !== undefined;
    started = now();
    if (!deferReceipt) report("received");
    if (!boundSource) throw new Error("Selected forecast evidence is unavailable.");
    const { basis, model, diagnosticCatalogs, assertProof } = boundSource;
    const boundOwnership = (offeredSource ? transportedBasis === undefined : basis === retainedBasis) ? "retained_source" : "transported_source";
    const reportBound = () => {
      ownership = boundOwnership;
      report("source_bound");
    };
    if (!deferReceipt) reportBound();
    assertProof();
    let restore: ReplayRestoreMeasurement | undefined;
    type Phase = import("../../src/application/mortgageChartData.js").HouseholdEvidencePhase;
    // Only the fixed restore phase vocabulary can be queued here. Selection
    // and replay phases begin after sourceAdmitted and are delivered live.
    const pendingPhases: { phase: Phase; counts?: EvidenceWorkerResponse["verification"] }[] = [];
    let awaitingAdmission = deferReceipt;
    const observation = { now: () => clock.now(), ...(deferReceipt ? { buffersRestorePhases: true as const } : {}), phase: (phase: Phase,
      counts?: EvidenceWorkerResponse["verification"]) => {
        if (awaitingAdmission) {
          if (progress) pendingPhases.push({ phase, ...(counts === undefined ? {} : { counts }) });
          else if (counts) verification = counts;
        } else {
          if (counts) verification = counts;
          report(phase);
        }
      },
      sourceAdmitted: (observe: (() => void) | undefined) => {
        if (observe !== undefined) reobserveProgress = observe;
        if (!awaitingAdmission) return;
        if (guardReceipt && !observe) throw new Error("Selected source observation unavailable");
        // These notifications describe completed milestones. The clock/heap
        // samples belong to delivery, and each externally invoked callback is
        // surrounded by independent observations of the admitted source.
        awaitingAdmission = false;
        report("received");
        reportBound();
        for (const { phase, counts } of pendingPhases) {
          if (counts) verification = counts;
          report(phase);
        }
        pendingPhases.length = 0;
      },
      record: (measurement: ReplayRestoreMeasurement) => { restore = measurement; } };
    const admitted: { selection?: HouseholdEvidenceMeasurements; restoredAt: number | undefined } = { restoredAt: undefined };
    const onRestored = (measurements: HouseholdEvidenceMeasurements, observeConsumerDebt?: () => void) => {
      if (reobserveProgress === undefined && observeConsumerDebt !== undefined) reobserveProgress = observeConsumerDebt;
      admitted.selection = measurements;
      sourceIdentityMatched = true;
      admitted.restoredAt = now();
      report("restored", { ...measurements, ...(restore === undefined ? {} : { restore }) });
    };
    const result = request.operation === "monthly_evidence"
      ? { detail: inspectMonthlyMoney({ proof: basis, request, catalogs: diagnosticCatalogs, observation, model, onRestored }) }
      : { window: inspectSelectedMortgageWindow(basis, request, diagnosticCatalogs, observation, model, onRestored) };
    const { selection, restoredAt } = admitted;
    if (selection === undefined) throw new Error("Selected forecast period is unavailable.");
    const projectedAt = now();
    const heap = sampledJsHeapBytes();
    const measurements = { ...selection,
      ...(restore === undefined ? {} : { restore }),
      ...(started === undefined || restoredAt === undefined ? {} : { restoreAndSourceValidationMs: Math.max(0, restoredAt - started) }),
      ...(restoredAt === undefined || projectedAt === undefined ? {} : { replayAndProjectionMs: Math.max(0, projectedAt - restoredAt) }),
      ...(heap === undefined ? {} : { workerHeapAfterBytes: heap }) };
    report("projected");
    const response = { ...boundary, outcome: "result" as const, ...result, measurements, ownership, sourceIdentityMatched, ...(verification ? { verification } : {}), ...timing() };
    reobserve();
    if (reobserveProgress === undefined) restoreHouseholdForecastEvidence(basis, model);
    assertProof();
    return response;
  } catch {
    if (source === boundSource) source = undefined;
    // Portable messages contain no financial facts or raw runtime errors.
    return { ...boundary, outcome: "error", ownership, sourceIdentityMatched: false, ...(verification ? { verification } : {}), error: "Monthly evidence has missing or mismatched period/source data. Update the forecast and retry.", ...timing() };
  }
}
