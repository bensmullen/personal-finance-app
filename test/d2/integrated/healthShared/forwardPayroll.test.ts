import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, scope, position, credit } from "./payrollFixture.js";
import { bank } from "../../health/premiums/payrollBinding/fixtures.js";
import { compileHouseholdKernelForRun } from "../../../../src/application/householdProjection.js";
import { runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { authoritativeFsaRestrictedPlan, qualifyFsaRestrictedEvent } from "../../../../src/state/index.js";
import { instant } from "../../../../src/time/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { money } from "../../../../src/values/index.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import type { ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";

describe("Forward independently signed payroll and restricted FSA cohort", () => {
  const engineGrowth = new Map<number, Record<string, number>>();
  const workerGrowth = new Map<number, Record<string, number>>();
  it.each([1, 12, 24])("posts one signed paycheck in both engines across %s months", months => {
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
    engineGrowth.set(months, measurements);
    console.info("Forward signed payroll engine measurements", JSON.stringify({ months, ...measurements, parentSource: f.sourceWork(),
      timingMs: { setupAndCompile: compiledAt - started, detail: detailAt - compiledAt, reference: referenceAt - detailAt } }));
  });

  it.each([1, 12, 24])("restores and reobserves the signed paycheck in a fresh worker across %s months", months => {
    const key = `forward-signed-worker-${months}`;
    const f = fixture(key, true, { forwardMonths: months, measureSourceWork: true });
    const { model, request } = f.configured!;
    const result = worker(model, request, months, "available", key);
    expect(result).toMatchObject({ cash: Array(months).fill("1350"), selected: "result", sourceIdentityMatched: true, restoredProof: {
      cash: "1350", remaining: "1000", employeeFunded: "100", employerFunded: "25", transactions: expect.arrayContaining(["payroll_income"]),
      payroll: [{ date: f.runContext.asOf, gross: "2000", expenses: ["100", "300"], contribution: "100", withholding: "150" }],
      history: [["open", f.runContext.asOf, null], ["employer", f.runContext.asOf, "open"], ["employee", f.runContext.asOf, "employer-grant"]],
      medicalSettlementCount: 0 } });
    expect(result.monthly).toMatchObject({ income: "2000", payroll: "2000", employee: "100", deposited: "1350", cashChange: "1350",
      withholdingAmount: "150", totalUses: "650", health: { payrollPremium: "300", payrollFsa: "100", medicalPaid: "0", medicalReimbursed: "0" } });
    workerGrowth.set(months, result.measurements);
    expect(result.measurements.sharedReplayProofCount).toBe(1);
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
    console.info("Forward signed payroll worker measurements", JSON.stringify({ months, ...result.measurements,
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

  it.each(["unregistered", "missing", "wrong_job", "wrong_member", "wrong_bank", "terminated", "early_changed", "late_revoked", "final_changed"])("fails closed on fresh worker source loss or amendment (%s)", mode => {
    const key = `forward-signed-negative-${mode}`;
    const f = fixture(key, true, { forwardMonths: 1, measureSourceWork: true });
    const { model, request } = f.configured!;
    const result = worker(model, request, 1, mode, key);
    if (["early_changed", "late_revoked", "final_changed"].includes(mode)) {
      expect(result).toMatchObject({ cash: ["1350"], selected: "error", sourceIdentityMatched: false,
        changedAtReceipt: mode === "early_changed", projected: mode !== "early_changed",
        revokedAtProjection: mode === "late_revoked", changedAtDelivery: mode === "final_changed",
        selectedError: "Monthly evidence has missing or mismatched period/source data. Update the forecast and retry." });
      expect(result.monthly).toBeUndefined();
    } else expect(result).toMatchObject({ rejected: true });
    console.info("Forward signed payroll worker source refusal", JSON.stringify({ mode, timingMs: result.timingMs }));
  });

  it("bounds avoidable worker payload growth", () => {
    expect([...engineGrowth.keys()]).toEqual([1, 12, 24]);
    expect([...workerGrowth.keys()]).toEqual([1, 12, 24]);
    for (const field of ["baselineRequestBytes", "baselineResponseBytes", "monthlyRequestBytes", "monthlyResponseBytes", "replayProofBytes",
      "reads", "rawBytes", "uniqueRawBytes",
      "wageReads", "healthReads", "bankReads", "selectionReads", "frontierReads", "wageBytes", "healthBytes", "bankOriginalBytes",
      "selectionOriginalBytes", "frontierOriginalBytes"]) {
      expect(workerGrowth.get(12)![field]!, field).toBeGreaterThan(0);
      expect(workerGrowth.get(24)![field]!, field).toBeLessThanOrEqual(workerGrowth.get(12)![field]! * 2.5);
    }
    for (const field of ["compilerRequestBytes", "compilerCanonicalBytes", "restrictedStateBytes", "claimBytes",
      "fsaRestrictedHistoryEntriesChecked", "fsaRestrictedHistoryNodesVisited"]) {
      expect(engineGrowth.get(12)![field]!, field).toBeGreaterThan(0);
      expect(engineGrowth.get(24)![field]!, field).toBeLessThanOrEqual(engineGrowth.get(12)![field]! * 2.5);
    }
    for (const sample of engineGrowth.values()) {
      expect(sample.restrictedEvents).toBe(3);
    }
    for (const sample of workerGrowth.values()) {
      expect(sample.uniqueOriginals).toBe(3);
    }
    expect(engineGrowth.get(24)!.stateClaims).toBeLessThanOrEqual(engineGrowth.get(12)!.stateClaims! * 2.5);
  });
});

function worker(model: NonNullable<ReturnType<typeof fixture>["configured"]>["model"],
  request: NonNullable<ReturnType<typeof fixture>["configured"]>["request"], months: number, mode: string, publisher: string) {
  const message: ForecastWorkerRequest = { operation: "baseline_forecast", requestId: 1, model, request,
    fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: { runId: request.runIdentity,
      dataClassification: "synthetic", modelCounts: {}, executionLocation: "browser_worker", cacheState: "miss" } };
  const dir = mkdtempSync(join(tmpdir(), "pfm-forward-payroll-worker-"));
  try {
    const payload = join(dir, "payload.json");
    writeFileSync(payload, JSON.stringify(message));
    const started = performance.now();
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL("./payrollWorker.ts", import.meta.url))], { encoding: "utf8", env: { ...process.env,
        PFM_HEALTH_PAYROLL_PAYLOAD: payload, PFM_HEALTH_PAYROLL_MONTHS: String(months), PFM_HEALTH_PAYROLL_MODE: mode, PFM_HEALTH_PAYROLL_PUBLISHER: publisher } });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout);
    return { ...result, timingMs: { ...result.timingMs, childProcess: performance.now() - started } };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
