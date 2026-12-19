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
  const growth = new Map<number, Record<string, number>>();
  it.each([1, 12, 24])("executes and independently restores one signed paycheck across %s months", months => {
    const f = fixture(`forward-signed-${months}`, true, { forwardMonths: months, measureSourceWork: true });
    const { model, request } = f.configured!;
    const context = f.runContext;
    expect(context.asOf).toBe(context.simulationStart);
    expect(context.dataCutoff).toBe(context.asOf);
    const compiled = compileHouseholdKernelForRun(model, request.compiler, context);
    if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
    const kernel = compiled.value.kernel;
    const engineWork: Record<string, number> = {};
    const detail = runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" }, {
      clock: { now: () => 0 }, context: { runId: context.runId, dataClassification: "synthetic", modelCounts: {},
        executionLocation: "local_node", cacheState: "not_applicable" },
      sink: { record: measurement => Object.assign(engineWork, measurement.resources?.structuralCounters ?? {}) },
    });
    const reference = runReference({ compiled: kernel.executable, runContext: context });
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
    const result = worker(model, request, months, "available", `forward-signed-${months}`);
    expect(result).toMatchObject({ cash: Array(months).fill("1350"), selected: "result", restoredProof: {
      cash: "1350", remaining: "1000", employeeFunded: "100", employerFunded: "25", transactions: expect.arrayContaining(["payroll_income"]) } });
    expect(result.monthly).toMatchObject({ income: "2000", payroll: "2000", employee: "100", deposited: "1350", cashChange: "1350",
      withholdingAmount: "150", totalUses: "650", health: { payrollPremium: "300", payrollFsa: "100", medicalPaid: "0", medicalReimbursed: "0" } });
    const measurements = { ...result.measurements, ...engineWork,
      compilerRequestBytes: Buffer.byteLength(JSON.stringify(request.compiler)),
      compilerCanonicalBytes: Buffer.byteLength(canonicalSerialize(kernel.canonicalInputs)),
      restrictedStateBytes: Buffer.byteLength(canonicalSerialize(detail.state.fsaRestrictedEvents ?? {})),
      restrictedEvents: Object.keys(detail.state.fsaRestrictedEvents ?? {}).length,
      stateClaims: Object.keys(detail.state.obligations ?? {}).length,
      claimBytes: Buffer.byteLength(canonicalSerialize(detail.state.obligations ?? {})),
    };
    growth.set(months, measurements);
    console.info("Forward signed payroll worker measurements", JSON.stringify({ months, ...measurements, parentSource: f.sourceWork() }));
  });

  it("rejects the actual opening paycheck before its observation cutoff", () => {
    const f = fixture("forward-before-cutoff", true, { forwardMonths: 1, measureSourceWork: true });
    const context = { ...f.context, dataCutoff: instant("2025-12-31T23:59:59.999Z") };
    expect(() => qualifyFsaRestrictedEvent(f.ref(f.payrollEvent), context, context))
      .toThrow("Invalid FSA original reference or observation boundary");
  });

  it.each(["unregistered", "missing", "wrong_job", "wrong_member", "wrong_bank", "terminated", "late_revoked"])("fails closed on fresh worker source loss or amendment (%s)", mode => {
    const key = `forward-signed-negative-${mode}`;
    const f = fixture(key, true, { forwardMonths: 1, measureSourceWork: true });
    const { model, request } = f.configured!;
    expect(worker(model, request, 1, mode, key)).toMatchObject(mode === "late_revoked" ?
      { cash: ["1350"], selected: "error", revokedAtProjection: true } : { rejected: true });
  });

  it("bounds avoidable worker payload growth", () => {
    expect([...growth.keys()]).toEqual([1, 12, 24]);
    for (const field of ["baselineRequestBytes", "baselineResponseBytes", "monthlyRequestBytes", "monthlyResponseBytes", "replayProofBytes",
      "compilerRequestBytes", "compilerCanonicalBytes", "restrictedStateBytes", "claimBytes", "reads", "rawBytes", "uniqueRawBytes",
      "wageReads", "healthReads", "bankReads", "selectionReads", "frontierReads", "wageBytes", "healthBytes", "bankOriginalBytes",
      "selectionOriginalBytes", "frontierOriginalBytes", "fsaRestrictedHistoryEntriesChecked", "fsaRestrictedHistoryNodesVisited"]) {
      expect(growth.get(12)![field]!, field).toBeGreaterThan(0);
      expect(growth.get(24)![field]!, field).toBeLessThanOrEqual(growth.get(12)![field]! * 2.5);
    }
    for (const sample of growth.values()) {
      expect(sample.restrictedEvents).toBe(3);
      expect(sample.uniqueOriginals).toBe(3);
    }
    expect(growth.get(24)!.stateClaims).toBeLessThanOrEqual(growth.get(12)!.stateClaims! * 2.5);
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
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
      fileURLToPath(new URL("./payrollWorker.ts", import.meta.url))], { encoding: "utf8", env: { ...process.env,
        PFM_HEALTH_PAYROLL_PAYLOAD: payload, PFM_HEALTH_PAYROLL_MONTHS: String(months), PFM_HEALTH_PAYROLL_MODE: mode, PFM_HEALTH_PAYROLL_PUBLISHER: publisher } });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    return JSON.parse(child.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
