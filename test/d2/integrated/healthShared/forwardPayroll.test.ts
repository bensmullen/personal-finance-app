import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, scope, position, credit, id } from "./payrollFixture.js";
import { bank } from "../../health/premiums/payrollBinding/fixtures.js";
import { compileHouseholdKernelForRun } from "../../../../src/application/householdProjection.js";
import { runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { authoritativeFsaRestrictedPlan, qualifyFsaRestrictedEvent } from "../../../../src/state/index.js";
import { instant } from "../../../../src/time/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { money } from "../../../../src/values/index.js";
import { domainId } from "../../../../src/identity/index.js";
import { calculationFingerprint, executeForecastWorkerRequest as calculate } from "../../../../src/application/interactiveForecast.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import type { EvidenceWorkerRequest, ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";

describe("Forward independently signed payroll and restricted FSA cohort", () => {
  const horizons = [1, 12, 24];
  // Only checked numeric observations are shared; live publishers and worker
  // state belong to the individual measurement and are never reused by a test.
  const engineSamples = new Map<number, Readonly<Record<string, number>>>();
  const workerSamples = new Map<number, Readonly<Record<string, number>>>();

  function measureEngines(months: number): Readonly<Record<string, number>> {
    const cached = engineSamples.get(months);
    if (cached !== undefined) return cached;
    const started = performance.now();
    const f = fixture(`forward-signed-engine-${months}`, true, { forwardMonths: months, measureSourceWork: true });
    const { model, request } = f.configured!;
    const context = f.runContext;
    expect(context.asOf).toBe(context.simulationStart);
    expect(context.dataCutoff).toBe(context.asOf);
    const compiled = compileHouseholdKernelForRun(model, request.compiler, context);
    if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
    const kernel = compiled.value.kernel;
    const compiledAt = performance.now();
    const engineWork: Record<string, number> = {};
    const detail = runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" }, {
      clock: { now: () => 0 }, context: { runId: context.runId, dataClassification: "synthetic", modelCounts: {},
        executionLocation: "local_node", cacheState: "not_applicable" },
      sink: { record: measurement => Object.assign(engineWork, measurement.resources?.structuralCounters ?? {}) },
    });
    const detailAt = performance.now();
    const reference = runReference({ compiled: kernel.executable, runContext: context });
    const referenceAt = performance.now();
    for (const result of [detail, reference]) {
      expect(result.reachedThrough, JSON.stringify(result.diagnostics)).toBe(context.simulationEnd);
      expect(result.state.accounts[bank]?.cash).toEqual(money("1350"));
      expect(result.state.positions[position]?.carryingValue).toEqual(money("200"));
      expect(authoritativeFsaRestrictedPlan(result.state, scope)?.balance).toMatchObject({ currentRemaining: money("1000"), employeeFunded: money("100"), employerFunded: money("25") });
      const history = Object.values(result.state.fsaRestrictedEvents ?? {}).sort((a, b) => a.ordinal - b.ordinal);
      expect(history.map(event => [event.effect.kind, event.context.eventAt, event.predecessor])).toEqual([
        ["open", context.asOf, null], ["employer", context.asOf, "open"], ["employee", context.asOf, "employer-grant"],
      ]);
      expect(result.outputCapabilities).toMatchObject({ fsaCashSettlement: { status: "incomplete" } });
      const payroll = result.periods.flatMap(period => period.transactions).filter(tx => tx.type === "payroll_income");
      expect(payroll).toHaveLength(1);
      expect(payroll[0]!.date).toBe(context.simulationStart);
      expect(payroll[0]!.legs.filter(leg => leg.type === "expense").map(leg => leg.amount.amount.toString()).sort()).toEqual(["100", "300"]);
      expect(payroll[0]!.legs.find(leg => leg.type === "income")?.amount).toEqual(money("2000"));
      expect(payroll[0]!.legs.find(leg => leg.type === "asset" && leg.entityId === position)?.amount).toEqual(money("100"));
      expect(payroll[0]!.legs.find(leg => leg.type === "asset" && leg.entityId === credit.creditPositionId)?.amount).toEqual(money("150"));
      expect(Object.keys(result.state.d2SettlementReceipts ?? {})).toHaveLength(0);
    }
    expect(canonicalSerialize(detail.state)).toBe(canonicalSerialize(reference.state));
    const measurements = { ...engineWork,
      compilerRequestBytes: Buffer.byteLength(JSON.stringify(request.compiler)),
      compilerCanonicalBytes: Buffer.byteLength(canonicalSerialize(kernel.canonicalInputs)),
      restrictedStateBytes: Buffer.byteLength(canonicalSerialize(detail.state.fsaRestrictedEvents ?? {})),
      restrictedEvents: Object.keys(detail.state.fsaRestrictedEvents ?? {}).length,
      stateClaims: Object.keys(detail.state.obligations ?? {}).length,
      claimBytes: Buffer.byteLength(canonicalSerialize(detail.state.obligations ?? {})),
    };
    console.info("Forward signed payroll engine measurements", JSON.stringify({ months, ...measurements, parentSource: f.sourceWork(),
      timingMs: { setupAndCompile: compiledAt - started, detail: detailAt - compiledAt, reference: referenceAt - detailAt } }));
    const sample = Object.freeze(measurements);
    engineSamples.set(months, sample);
    return sample;
  }

  function measureWorker(months: number): Readonly<Record<string, number>> {
    const cached = workerSamples.get(months);
    if (cached !== undefined) return cached;
    const key = `forward-signed-worker-${months}`;
    const f = fixture(key, true, { forwardMonths: months, measureSourceWork: true });
    const { model, request } = f.configured!;
    const result = worker(model, request, months, "available", key);
    expect(result).toMatchObject({ cash: Array(months).fill("1350"), selected: "result", sourceIdentityMatched: true });
    if (months === 1) expectRestoredPayroll(result.restoredProof, f.runContext.asOf);
    expect(result.monthly).toMatchObject({ income: "2000", payroll: "2000", employee: "100", deposited: "1350", cashChange: "1350",
      withholdingAmount: "150", totalUses: "650", health: { payrollPremium: "300", payrollFsa: "100", medicalPaid: "0", medicalReimbursed: "0" } });
    expect(result.measurements.sharedReplayProofCount).toBe(1);
    expect(result.sourcePhases.progress).toEqual([]);
    console.info("Forward signed payroll worker measurements", JSON.stringify({ months, ...result.measurements,
      timingMs: result.timingMs, sourcePhases: result.sourcePhases }));
    const sample: Readonly<Record<string, number>> = Object.freeze({ ...result.measurements });
    workerSamples.set(months, sample);
    return sample;
  }

  it.each(horizons)("posts one signed paycheck in both engines across %s months", months => {
    measureEngines(months);
  });

  it.each(horizons)("restores and reobserves the signed paycheck in a fresh worker across %s months", months => {
    measureWorker(months);
  });

  it.each([1, 12, 24])("independently qualifies cold and warm portable payroll and rejects withdrawn originals across %s months", months => {
    const key = `forward-signed-portable-${months}`;
    const f = fixture(key, true, { forwardMonths: months, measureSourceWork: true });
    const { model, request } = f.configured!;
    const result = worker(model, request, months, "portable", key);
    expect(result.cash).toEqual(Array(months).fill("1350"));
    expectRestoredPayroll(result.restoredProof, f.runContext.asOf);
    expect(result.sourcePhases).toHaveProperty("warmRestore");
    expect(result.sourcePhases).toHaveProperty("revokedWarmAndCold");
    expect(result.newSelectionRejected).toBe(true);
    console.info("Forward signed payroll portable measurements", JSON.stringify({ months, timingMs: result.timingMs, sourcePhases: result.sourcePhases }));
  });

  it("independently rejects a new selection after a successful selected original is withdrawn", () => {
    const key = "forward-signed-reselection";
    const f = fixture(key, true, { forwardMonths: 1, measureSourceWork: true });
    const { model, request } = f.configured!;
    expect(worker(model, request, 1, "reselect", key)).toMatchObject({ cash: ["1350"], selected: "result",
      sourceIdentityMatched: true, newSelectionRejected: true, monthly: { income: "2000", cashChange: "1350" } });
  });

  it("rejects cold and warm portable history and a genuinely new selection after BANK permission changes", () => {
    const key = "forward-signed-bank-portable";
    const f = fixture(key, true, { forwardMonths: 1, measureSourceWork: true });
    const { model, request } = f.configured!;
    const result = worker(model, request, 1, "bank_portable", key);
    expect(result.cash).toEqual(["1350"]);
    expectRestoredPayroll(result.restoredProof, f.runContext.asOf);
    expect(result.newSelectionRejected).toBe(true);
    expect(result.sourcePhases).toHaveProperty("revokedWarmAndCold");
  });

  it("observes a transient receipt amendment in a worker with only a transported model and proof", () => {
    const key = "forward-signed-cold-selection";
    const f = fixture(key, true, { forwardMonths: 1, measureSourceWork: true });
    const { model, request } = f.configured!;
    const result = worker(model, request, 1, "cold_received", key);
    expect(result).toMatchObject({ received: true, bound: false, outcome: "error", sourceIdentityMatched: false });
    expect(result).not.toHaveProperty("detail");
  });

  it("independently observes every requested progress notification and the final delivery", () => {
    const key = "forward-signed-worker-progress";
    const f = fixture(key, true, { forwardMonths: 1, measureSourceWork: true });
    const { model, request } = f.configured!;
    const result = worker(model, request, 1, "progress", key);
    expect(result).toMatchObject({ cash: ["1350"], selected: "result", sourceIdentityMatched: true,
      monthly: { income: "2000", cashChange: "1350", health: { payrollPremium: "300", payrollFsa: "100" } } });
    const progress = result.sourcePhases.progress as { phase: string; elapsedMs: number; source: Record<string, number> }[];
    const phases = progress.map(sample => sample.phase);
    expect(phases.slice(0, 2)).toEqual(["received", "source_bound"]);
    expect(phases.filter(phase => phase === "restore_started")).toHaveLength(1);
    expect(phases.filter(phase => phase === "source_requalified")).toHaveLength(1);
    expect(phases).not.toContain("restore_warm");
    expect(phases.at(-1)).toBe("projected");
    let previous = result.sourcePhases.baseline as Record<string, number>;
    for (const sample of [...progress, { phase: "delivery", source: result.sourcePhases.selected }]) {
      for (const field of ["reads", "wageReads", "healthReads", "bankReads", "selectionReads", "frontierReads"])
        expect(sample.source[field], `${sample.phase}: ${field}`).toBeGreaterThan(previous[field]!);
      previous = sample.source;
    }
    // The buffered restore phases perform only the same post/pre observation
    // pair as the projected callback and final delivery, with no replay work
    // in between. Compare actual independent publisher reads, not timing alone.
    const lastRestore = phases.indexOf("checkpoints_validated");
    expect(lastRestore).toBeGreaterThan(1);
    for (const field of ["reads", "wageReads", "healthReads", "bankReads", "selectionReads", "frontierReads"]) {
      const deliveryReads = result.sourcePhases.selected[field] - progress.at(-1)!.source[field]!;
      for (let index = 1; index <= lastRestore; index++)
        expect(progress[index]!.source[field]! - progress[index - 1]!.source[field]!, `${phases[index]}: ${field}`).toBe(deliveryReads);
    }
    console.info("Forward signed payroll progress observations", JSON.stringify({ ...result.measurements,
      timingMs: result.timingMs, sourcePhases: result.sourcePhases }));
  });

  it("refuses a signed payroll whose actual same-instant predecessor was omitted from selected work", () => {
    const f = fixture("forward-missing-grant", true, { forwardMonths: 1, measureSourceWork: true, omitForwardGrantFromSelection: true });
    const { model, request } = f.configured!;
    const context = f.runContext;
    const compiled = compileHouseholdKernelForRun(model, request.compiler, context);
    if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
    const { kernel } = compiled.value;
    const opening = kernel.executable.reconciledOpeningState;
    for (const result of [runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" }),
      runReference({ compiled: kernel.executable, runContext: context })]) {
      expect(result.status).toBe("incomplete");
      expect(result.stoppedAt).toBe(context.simulationStart);
      expect(result.periods).toHaveLength(0);
      expect(result.state.accounts[bank]?.cash).toEqual(money("0"));
      for (const field of ["accounts", "positions", "liabilities", "obligations", "identities", "d2PostedTransactions", "d2SettlementReceipts"] as const)
        expect(canonicalSerialize(result.state[field] ?? {}), field).toBe(canonicalSerialize(opening[field] ?? {}));
      expect(authoritativeFsaRestrictedPlan(result.state, scope)).toBeUndefined();
      expect(Object.keys(result.state.fsaRestrictedEvents ?? {})).toHaveLength(0);
      expect(result.diagnostics.some(diagnostic => diagnostic.message.includes("predecessor is absent from the selected restricted work"))).toBe(true);
    }
  });

  it("rejects the actual opening paycheck before its observation cutoff", () => {
    const f = fixture("forward-before-cutoff", true, { forwardMonths: 1, measureSourceWork: true });
    const context = { ...f.context, dataCutoff: instant("2025-12-31T23:59:59.999Z") };
    expect(() => qualifyFsaRestrictedEvent(f.ref(f.payrollEvent), context, context))
      .toThrow("Invalid FSA original reference or observation boundary");
  });

  it.each(["premium_withdrawal", "premium_amendment", "bank_revocation", "bank_direction", "bank_owner"] as const)(
    "reobserves %s on the identical captured compact employee event", change => {
      const f = fixture(`forward-compact-memo-${change}`, false, { forwardMonths: 1, measureSourceWork: true });
      const reference = f.ref(f.payrollEvent);
      const captured = f.compactDocuments.get(reference.eventId);
      const qualify = () => qualifyFsaRestrictedEvent(reference, f.context, f.context);
      const first = qualify();
      expect(first.effect).toMatchObject({ kind: "employee", amount: money("100") });
      const initialReads = f.producerWork();
      expect(qualify()).toEqual(first);
      const repeatedReads = f.producerWork();
      if (change === "premium_withdrawal") f.revokePremium();
      if (change === "premium_amendment") f.amendPremium({ expenseId: domainId("expense", id(98)) });
      if (change === "bank_revocation") f.changeBank("revoked");
      if (change === "bank_direction") f.changeBank("wrong_direction");
      if (change === "bank_owner") f.changeBank("wrong_owner");
      const before = f.producerWork();
      expect(f.compactDocuments.get(reference.eventId)).toBe(captured);
      expect(f.ref(f.payrollEvent)).toEqual(reference);
      expect(qualify).toThrow(/FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED/);
      expect(repeatedReads.healthReads).toBeGreaterThan(initialReads.healthReads);
      expect(repeatedReads.bankReads).toBeGreaterThan(initialReads.bankReads);
      const after = f.producerWork();
      expect(after.bankReads).toBeGreaterThan(before.bankReads);
      if (change.startsWith("premium")) expect(after.healthReads).toBeGreaterThan(before.healthReads);
      // The same-instant independent employer grant has no household BANK or
      // premium dependency. Its original still qualifies in its own right.
      expect(qualifyFsaRestrictedEvent(f.ref(f.grantDocument!), f.context).effect)
        .toMatchObject({ kind: "employer", amount: money("25") });
    });

  it.each([true, false])("keeps the exact zero FSA employee occurrence qualified only while its sources support it (person BANK=%s)", ownBank => {
    const f = fixture(`forward-zero-memo-${ownBank}`, ownBank, { forwardMonths: 1, measureSourceWork: true, zeroFsa: true });
    const qualify = () => qualifyFsaRestrictedEvent(f.ref(f.payrollEvent), f.context, f.context);
    expect(qualify().effect).toMatchObject({ kind: "employee", amount: money("0") });
    if (ownBank) f.revokePremium();
    else f.changeBank("revoked");
    expect(qualify).toThrow(/FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED/);
  });

  it.each([true, false])("reobserves only applicable external dependencies for FSA-only payroll (person BANK=%s)", ownBank => {
    const f = fixture(`forward-fsa-only-memo-${ownBank}`, ownBank, { forwardMonths: 1, measureSourceWork: true, noPremium: true });
    const qualify = () => qualifyFsaRestrictedEvent(f.ref(f.payrollEvent), f.context, f.context);
    expect(qualify().effect).toMatchObject({ kind: "employee", amount: money("100") });
    const before = f.producerWork();
    expect(qualify().effect.kind).toBe("employee");
    const after = f.producerWork();
    expect(after.healthReads).toBe(before.healthReads);
    expect(after.bankReads - before.bankReads).toBe(ownBank ? 0 : 1);
    // Person-owned direct FSA evidence uses its signed owned-account original.
    // The actual wage writer separately observes its registered BANK route.
    if (!ownBank) {
      f.changeBank("revoked");
      expect(qualify).toThrow(/FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED/);
    }
  });

  it.each(["unregistered", "missing", "wrong_job", "wrong_member", "wrong_bank", "terminated", "early_changed", "bound_changed", "restored_changed", "late_revoked",
    "bank_late_revoked", "premium_same_revision", "final_changed"])("fails closed on fresh worker source loss or amendment (%s)", mode => {
    const key = `forward-signed-negative-${mode}`;
    const f = fixture(key, true, { forwardMonths: 1, measureSourceWork: true });
    const { model, request } = f.configured!;
    const result = worker(model, request, 1, mode, key);
    if (["early_changed", "bound_changed", "restored_changed", "late_revoked", "bank_late_revoked", "premium_same_revision", "final_changed"].includes(mode)) {
      expect(result).toMatchObject({ cash: ["1350"], selected: "error", sourceIdentityMatched: false,
        changedAtReceipt: mode === "early_changed", changedAtBinding: mode === "bound_changed" || mode === "premium_same_revision", changedAtRestore: mode === "restored_changed",
        projected: mode === "late_revoked" || mode === "bank_late_revoked" || mode === "final_changed",
        revokedAtProjection: mode === "late_revoked" || mode === "bank_late_revoked", changedAtDelivery: mode === "final_changed",
        selectedError: "Monthly evidence has missing or mismatched period/source data. Update the forecast and retry." });
      expect(result.monthly).toBeUndefined();
    } else expect(result).toMatchObject({ rejected: true });
    console.info("Forward signed payroll worker source refusal", JSON.stringify({ mode, timingMs: result.timingMs }));
  });

  it("bounds avoidable worker payload growth", () => {
    const engineGrowth = new Map(horizons.map(months => [months, measureEngines(months)]));
    const workerGrowth = new Map(horizons.map(months => [months, measureWorker(months)]));
    for (const months of horizons) {
      expect(measureEngines(months)).toBe(engineGrowth.get(months));
      expect(measureWorker(months)).toBe(workerGrowth.get(months));
    }
    expect([...engineGrowth.keys()]).toEqual([1, 12, 24]);
    expect([...workerGrowth.keys()]).toEqual([1, 12, 24]);
    for (const field of ["baselineRequestBytes", "baselineResponseBytes", "monthlyRequestBytes", "monthlyResponseBytes", "replayProofBytes",
      "reads", "rawBytes", "uniqueRawBytes",
      "wageReads", "healthReads", "bankReads", "selectionReads", "frontierReads", "wageBytes", "healthBytes", "bankOriginalBytes",
      "selectionOriginalBytes", "frontierOriginalBytes"]) {
      for (const [months, sample] of workerGrowth) expect(sample[field], `${months} months: ${field}`).toBeGreaterThanOrEqual(0);
      expect(workerGrowth.get(12)![field]!, field).toBeGreaterThan(0);
      expect(workerGrowth.get(24)![field]!, field).toBeLessThanOrEqual(workerGrowth.get(12)![field]! * 2.5);
    }
    for (const field of ["compilerRequestBytes", "compilerCanonicalBytes", "restrictedStateBytes", "claimBytes",
      "fsaRestrictedHistoryEntriesChecked", "fsaRestrictedHistoryNodesVisited"]) {
      for (const [months, sample] of engineGrowth) expect(sample[field], `${months} months: ${field}`).toBeGreaterThanOrEqual(0);
      expect(engineGrowth.get(12)![field]!, field).toBeGreaterThan(0);
      expect(engineGrowth.get(24)![field]!, field).toBeLessThanOrEqual(engineGrowth.get(12)![field]! * 2.5);
    }
    for (const sample of engineGrowth.values()) {
      expect(sample.restrictedEvents).toBe(3);
      expect(sample.stateClaims).toBeGreaterThanOrEqual(0);
    }
    for (const sample of workerGrowth.values()) {
      expect(sample.uniqueOriginals).toBe(3);
    }
    expect(engineGrowth.get(24)!.stateClaims).toBeLessThanOrEqual(engineGrowth.get(12)!.stateClaims! * 2.5);
  });
});

function expectRestoredPayroll(proof: unknown, asOf: string): void {
  expect(proof).toMatchObject({ cash: "1350", remaining: "1000", employeeFunded: "100", employerFunded: "25",
    transactions: expect.arrayContaining(["payroll_income"]),
    payroll: [{ date: asOf, gross: "2000", expenses: ["100", "300"], contribution: "100", withholding: "150" }],
    history: [["open", asOf, null], ["employer", asOf, "open"], ["employee", asOf, "employer-grant"]], medicalSettlementCount: 0 });
}

function worker(model: NonNullable<ReturnType<typeof fixture>["configured"]>["model"],
  request: NonNullable<ReturnType<typeof fixture>["configured"]>["request"], months: number, mode: string, publisher: string) {
  const message: ForecastWorkerRequest = { operation: "baseline_forecast", requestId: 1, model, request,
    fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: { runId: request.runIdentity,
      dataClassification: "synthetic", modelCounts: {}, executionLocation: "browser_worker", cacheState: "miss" } };
  let payloadMessage: ForecastWorkerRequest | EvidenceWorkerRequest = message;
  if (mode === "cold_received") {
    // Produce the original baseline with its own publisher registration. The
    // selected worker installs the same independently constructed sources and
    // has no retained baseline or prior source observation handle.
    const response = calculate(message, { now: () => 0 });
    if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result))
      throw new Error("Expected independently admitted original baseline");
    const point = response.result.points[0]!;
    expect(point.cash.amount).toBe("1350");
    payloadMessage = { operation: "monthly_evidence", requestId: 2, startIndex: 0, liabilityId: "",
      fingerprint: point.traceRefs.find(row => row.replayArtifact !== undefined)!.traceId, points: [point],
      source: { model, basis: householdEvidenceProof(response.result.points)!,
        ...(response.result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: response.result.diagnosticCatalogs }) } };
  }
  const dir = mkdtempSync(join(tmpdir(), "pfm-forward-payroll-worker-"));
  try {
    const payload = join(dir, "payload.json");
    writeFileSync(payload, JSON.stringify(payloadMessage));
    const started = performance.now();
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL(mode === "cold_received" ? "./payrollColdWorker.ts" : "./payrollWorker.ts", import.meta.url))], { encoding: "utf8", env: { ...process.env,
        PFM_HEALTH_PAYROLL_PAYLOAD: payload, PFM_HEALTH_PAYROLL_MONTHS: String(months), PFM_HEALTH_PAYROLL_MODE: mode, PFM_HEALTH_PAYROLL_PUBLISHER: publisher } });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout);
    return { ...result, timingMs: { ...result.timingMs, childProcess: performance.now() - started } };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
