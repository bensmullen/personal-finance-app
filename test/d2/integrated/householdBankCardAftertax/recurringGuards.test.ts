import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PerformanceObserver } from "../../../../src/diagnostics/index.js";
import { householdPayrollHealthPostingEvidence } from "../../../../src/state/index.js";
import { replayHouseholdForecastWindow, runHouseholdKernel, type HouseholdKernelParticipant } from "../../../../src/simulation/householdExecution.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { portableHouseholdParticipant, restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import { runCompiledHouseholdProjection as runReferenceWages } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { instant } from "../../../../src/time/index.js";
import { decimal, money } from "../../../../src/values/index.js";
import { ids } from "../jointHousehold/s8Five/bank.js";
import { measureSourceWork, reads, type SourceWork } from "../jointHousehold/s8Five/sourceMeter.js";
import { faults, installRecurringSources, recurringFixture } from "./recurringSources.js";

installRecurringSources();
const countersFor = (fixture: ReturnType<typeof recurringFixture>) => {
  const counters: Record<string, number> = {};
  const observer: PerformanceObserver = { clock: { now: () => performance.now() },
    context: { runId: fixture.runContext.runId, dataClassification: "synthetic", modelCounts: { installments: fixture.pairs.length },
      executionLocation: "local_node", cacheState: "not_applicable" },
    sink: { record: measurement => Object.assign(counters, measurement.resources?.structuralCounters) } };
  return { counters, observer };
};

describe("#148 recurring premium and elected wage overlap guard", () => {
  it("keeps actual 1/12/24 guard work and consumed source bytes proportional", () => {
    const runs = [1, 12, 24].map(count => {
      const fixture = recurringFixture(count, { reverse: count === 24 });
      const { counters, observer } = countersFor(fixture);
      let beforeRelease: Record<string, SourceWork> | undefined;
      const record = observer.sink.record;
      let result!: ReturnType<typeof replayHouseholdForecastWindow>;
      let work: Record<string, SourceWork> = {};
      measureSourceWork(() => {
        result = runHouseholdKernel({ ...fixture, resultTier: "detail" }, {
          ...observer, sink: { record: measurement => {
            beforeRelease ??= Object.fromEntries([...reads].map(([family, stats]) => [family, { ...stats }]));
            record(measurement);
          } },
        });
        work = Object.fromEntries(reads);
      });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
      expect(result.state.accounts[ids.bank]!.cash).toEqual(money("10000").plus(money("399.63").times(decimal(String(count)))));
      const proofs = result.state.d2PostedTransactions!;
      expect(Object.keys(proofs)).toHaveLength(count * 2);
      expect(result.state.identities.generatedOccurrenceKeys).toHaveLength(count * 2);
      expect(result.periods.flatMap(period => period.transactions)).toHaveLength(count * 3);
      for (const { premium, wage, creditId, claimId } of fixture.pairs) {
        const expense = premium.original;
        expect(proofs[expense.settlement.id]?.transaction).toEqual(expense.settlement);
        expect(proofs[wage.transaction.id]?.transaction).toEqual(wage.transaction);
        expect(result.state.identities.postedTransactionIds).toContain(expense.recognition.id);
        expect(result.state.identities.generatedOccurrenceKeys).toEqual(expect.arrayContaining([expense.occurrenceId, wage.occurrenceId]));
        expect(result.state.obligations[expense.claimId]).toMatchObject({ originalAmount: money("300.37"), outstandingAmount: money("0") });
        const qualified = householdPayrollHealthPostingEvidence(proofs[wage.transaction.id]!, fixture.runContext);
        expect(qualified?.deduction).toMatchObject({ gross: money("1000"), employeeAmount: money("200"), employerAmount: money("100"),
          deductionInventory: [claimId], withholding: [{ jurisdiction: "US:FEDERAL", amount: money("100") }] });
        expect(qualified?.deduction.appliedJurisdictionWageBases).toHaveLength(4);
        expect(qualified?.deduction.appliedJurisdictionWageBases.every(base => base.after.equals(money("800")))).toBe(true);
        const yearCount = fixture.pairs.filter(pair => pair.creditId === creditId).length;
        expect(result.state.positions[creditId]?.carryingValue).toEqual(money(String(yearCount * 100)));
      }
      const baseline = {
        preparations: count * result.periods.length,
        observations: count * counters["participant.cash_flow.operations"]!,
        payrollOriginalQualifications: count * count + count * (count - 1) / 2,
      };
      expect(counters.premiumGuardPreparations).toBe(count);
      expect(counters.premiumGuardObservations).toBe(count);
      expect(counters.premiumPayrollRowsQualified).toBe(count);
      expect(counters.premiumPayrollHistoryCandidates).toBe(0);
      if (count >= 12) expect(counters.premiumPayrollHistoryIndexVisits).toBeGreaterThan(0);
      for (const family of ["premium", "wage", "payrollHealth", "premiumBank", "wageBank"]) {
        expect(work[family]!.consumedEnvelopeBytes).toBeGreaterThan(0);
        expect(work[family]!.count - beforeRelease![family]!.count).toBeGreaterThanOrEqual(count);
      }
      console.info("C1 recurring guard work", JSON.stringify({ count, baseline, counters, work, beforeRelease }));
      return { counters, work };
    });
    const twelve = runs[1]!, twentyFour = runs[2]!;
    for (const name of ["premiumGuardPreparations", "premiumGuardObservations", "premiumGuardGroupPreparations",
      "premiumGuardGroupObservations", "premiumPayrollRowsQualified", "premiumGuardDateIndexVisits",
      "premiumPayrollHistoryScopeLookups", "premiumPayrollHistoryIndexVisits"]) {
      expect(twentyFour.counters[name]!, name).toBeLessThanOrEqual(twelve.counters[name]! * (name.endsWith("IndexVisits") ? 3 : 2.5));
    }
    for (const [family, work] of Object.entries(twentyFour.work)) {
      const baseline = twelve.work[family]!;
      for (const metric of ["count", "bytes", "consumedEnvelopeBytes"] as const)
        expect(work[metric], `${family} ${metric}`).toBeLessThanOrEqual(baseline[metric] * 2.5);
    }
  }, 60_000);

  it.each(["plan-member", "coverage-member", "plan-payer"] as const)("rolls back %s in either posting order", overlap => {
    for (const afterPremium of [false, true]) {
      const fixture = recurringFixture(2, { overlap, afterPremium, reverse: afterPremium });
      const before = canonicalSerialize(fixture.opening);
      const result = runHouseholdKernel({ ...fixture, resultTier: "detail" });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("incomplete");
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ message: "DUPLICATE_PREMIUM_PAYROLL_ROUTE" }));
      expect(Object.keys(result.state.d2PostedTransactions!)).toEqual(expect.arrayContaining([
        fixture.pairs[0]!.wage.transaction.id, fixture.pairs[0]!.premium.original.settlement.id,
      ]));
      expect(Object.keys(result.state.d2PostedTransactions!)).toHaveLength(2);
      expect(canonicalSerialize(fixture.opening)).toBe(before);
      expect(canonicalSerialize(runHouseholdKernel(fixture).state)).toBe(canonicalSerialize(result.state));
    }
  });

  it("qualifies a distinct member and defers a withdrawn future original until its own event", () => {
    const fixture = recurringFixture(2, { overlap: "plan-unrelated" });
    expect(runHouseholdKernel(fixture).status).toBe("completed");
    faults.premium = "premium:1";
    const result = runHouseholdKernel(fixture);
    expect(result.status).toBe("incomplete");
    expect(Object.keys(result.state.d2PostedTransactions!)).toHaveLength(2);
    expect(result.state.d2PostedTransactions?.[fixture.pairs[0]!.wage.transaction.id]).toBeDefined();
    const artifact = createPortableHouseholdReplayArtifact(runHouseholdKernel(recurringFixture(2)));
    restorePortableHouseholdReplayArtifact(artifact);
    faults.wage = "wage:0";
    expect(() => restorePortableHouseholdReplayArtifact(artifact)).toThrow("HOUSEHOLD_REPLAY_BASIS_MISMATCH");
  });

  it("keeps external callback order and the native guard's original dispatch", () => {
    const fixture = recurringFixture(2);
    const ids = fixture.kernel.executable.participants!.map(participant => participant.id).sort();
    const seen: string[] = [];
    const external = (id: string): HouseholdKernelParticipant => ({ id, version: "1", economicInputs: {}, portableCodec: "d2-aftertax-source/v1",
      prepare: () => { seen.push(id); return { id, operations: [] }; } });
    const first = external("a-external"), last = external("z-external");
    const { counters, observer } = countersFor(fixture);
    const result = runHouseholdKernel({ ...fixture, participants: [last, first] }, observer);
    expect(result.status).toBe("completed");
    expect(seen).toEqual(result.periods.flatMap(() => [first.id, last.id]));
    expect(counters.premiumGuardPreparations).toBeUndefined();
    for (const id of ids) expect(counters[`participant.${id}.observations`]).toBe(counters["participant.cash_flow.operations"]);
  });

  it("rechecks an earlier premium after the outward performance callback", () => {
    const fixture = recurringFixture(2), { observer } = countersFor(fixture);
    expect(() => runHouseholdKernel({ ...fixture, resultTier: "detail" }, {
      ...observer, sink: { record: () => { faults.premium = "premium:0"; } },
    })).toThrow();
    expect(fixture.opening.d2PostedTransactions).toBeUndefined();
  });

  it("rejects a restored guard whose event time was moved off its signed stream", () => {
    const fixture = recurringFixture(1);
    const portable = portableHouseholdParticipant(fixture.kernel.executable.participants![0]!);
    const binding = portable.economicInputs as { context: object };
    const forged = restoreHouseholdParticipant({ ...portable, economicInputs: { ...binding,
      context: { ...binding.context, eventAt: instant("2030-03-20T00:00:00.000Z") } } });
    const result = runHouseholdKernel({ ...fixture, overlay: { participants: [forged] } });
    expect(result.status).toBe("incomplete");
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ message: "PREMIUM_ORIGINAL_NOT_QUALIFIED" }));
    expect(result.state).toEqual(fixture.opening);
  });

  it("matches the frozen reference for its supported elected wage path", () => {
    const fixture = recurringFixture(2);
    const { executionKernel: _kernel, participants: _participants, cashFlowInput, ...base } = fixture.kernel.executable;
    const reference = runReferenceWages({ runContext: fixture.runContext, compiled: {
      ...base, cashFlowInput: { ...cashFlowInput!, expenses: [] },
    } });
    const detail = runHouseholdKernel({ ...fixture, resultTier: "detail" });
    expect(reference.status, JSON.stringify(reference.diagnostics)).toBe("completed");
    expect(reference.state.accounts[ids.bank]!.cash).toEqual(money("11400"));
    expect(reference.state.positions).toEqual(detail.state.positions);
    for (const { wage } of fixture.pairs) {
      expect(reference.state.d2PostedTransactions?.[wage.transaction.id]).toEqual(detail.state.d2PostedTransactions?.[wage.transaction.id]);
    }
  });

  it.each([1, 12, 24])("replays %i signed payroll and premium occurrences in a fresh process", count => {
    const fixture = recurringFixture(count);
    const detail = runHouseholdKernel({ ...fixture, resultTier: "detail" }), summary = runHouseholdKernel(fixture);
    expect(summary.runMetadata).toEqual(detail.runMetadata);
    expect(summary.state).toEqual(detail.state);
    const selected = detail.periods.at(-1)!.period;
    const artifact = createPortableHouseholdReplayArtifact(summary);
    expect(replayHouseholdForecastWindow(restorePortableHouseholdReplayArtifact(artifact), selected).state).toEqual(detail.state);
    const dir = mkdtempSync(join(tmpdir(), "pfm-c1-")), path = join(dir, "payload.json");
    try {
      writeFileSync(path, JSON.stringify({ artifact, selected, count }));
      const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("./recurringWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 20_000,
        env: { ...process.env, PFM_C1_PAYLOAD: path } });
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({ state: canonicalSerialize(detail.state) });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});
