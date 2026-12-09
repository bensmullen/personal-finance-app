import { describe, expect, it } from "vitest";
import { authoritativeCheckpointDelta } from "../../../../src/state/index.js";
import { exportHouseholdReplayCheckpointRoots, householdReplayTerminalRoot,
  runHouseholdForecastSummary } from "../../../../src/simulation/householdExecution.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact,
  type ReplayExportMeasurement, type ReplayRestoreMeasurement } from "../../../../src/simulation/r3/replayArtifact.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { money } from "../../../../src/values/index.js";
import { publishedMixedRun } from "./mixedPortableWorker.js";

describe("mixed Medicare due and replay growth", () => {
  it("bounds full original reads, compact probes, sparse roots and wire graph work for 1, 12 and 24 months", () => {
    const fixture = publishedMixedRun([1, 12, 24]);
    const meter = fixture.book.scopeMeter;
    expect(meter.publishedRows).toBe(37);
    const counts = () => ({ ...meter });
    const statistics = (before: ReturnType<typeof counts>) => ({
      full: meter.reads - before.reads, rows: meter.fullRows - before.fullRows,
      compact: meter.compactReads - before.compactReads, bytes: meter.compactBytes - before.compactBytes,
      visits: meter.lookups - before.lookups, workAtPublication: meter.publishedRows - before.publishedRows,
    });
    const cases = fixture.runs.map((run, index) => {
      const f = fixture.build(run);
      const beforeRun = counts();
      const result = runHouseholdForecastSummary({ kernel: f.kernel, runContext: f.context });
      const producer = statistics(beforeRun);
      expect(result.reachedThrough).toBe(f.context.simulationEnd);
      expect(result.periods).toHaveLength(run.count);
      const rows = Object.values(result.state.medicareRouteDueCoverage!);
      for (const [kind, count] of [["inventory", run.count], ["zero", run.count], ["ssa", run.count],
        ["bank_paid", 1], ["bank_unfunded", run.count - 1]] as const)
        expect(rows.filter(row => row.kind === kind)).toHaveLength(count);
      expect(rows).toHaveLength(run.count * 4);
      expect(Object.keys(result.state.medicareRouteMonths!)).toHaveLength(run.count);
      expect(Object.keys(result.state.d2PostedTransactions!)).toHaveLength(run.count + 1);
      expect(result.state.identities.postedTransactionIds).toHaveLength(run.count * 2 + 1);
      expect(result.state.identities.generatedOccurrenceKeys).toHaveLength(run.count);
      expect(result.state.identities.recognitionIds).toHaveLength(run.count * 3);
      expect(result.state.identities.settlementIds).toHaveLength(run.count * 2 + 1);
      expect(result.periods.at(-1)!.cash.equals(money(["1584.94", "17204.94", "34244.94"][index]!))).toBe(true);
      expect(result.periods.at(-1)!.outstandingExpenseObligations!.equals(money(["0", "1320", "2760"][index]!))).toBe(true);

      const beforeExport = counts();
      let wire!: ReplayExportMeasurement;
      const artifact = createPortableHouseholdReplayArtifact(result, false, measurement => { wire = measurement; });
      const exporter = statistics(beforeExport);
      const beforeImport = counts();
      const samples: ReplayRestoreMeasurement[] = [];
      const observer = { now: () => 0, record: (measurement: ReplayRestoreMeasurement) => samples.push(measurement) };
      const cold = restorePortableHouseholdReplayArtifact(artifact, observer);
      const consumer = statistics(beforeImport);
      const beforeWarm = counts();
      expect(restorePortableHouseholdReplayArtifact(artifact, observer)).toBe(cold);
      const warm = statistics(beforeWarm);
      expect(samples.map(item => item.cache)).toEqual(["cold", "warm"]);
      expect(canonicalSerialize(cold.periods)).toBe(canonicalSerialize(result.periods));
      for (const phase of [producer, exporter, consumer, warm]) {
        expect(phase.rows).toBe(phase.full * run.count);
        expect(phase.workAtPublication).toBe(0);
        expect(phase.visits).toBe(phase.compact + phase.full); // One visible revision, one lookup per call.
        expect(phase.bytes / phase.compact).toBeLessThan(1000);
      }
      expect(producer.compact).toBeLessThanOrEqual(run.count + 12);
      expect(consumer.compact).toBeLessThanOrEqual(run.count + 24);
      expect(warm.compact).toBeLessThanOrEqual(12);
      expect(wire.materializedCheckpointStates).toBe(0);
      if (run.count === 24) {
        const roots = exportHouseholdReplayCheckpointRoots(result);
        expect(roots).toHaveLength(1);
        const first = roots[0]!.state, terminal = householdReplayTerminalRoot(result);
        const id = Object.keys(first.medicareRouteMonths!)[0]!;
        expect(terminal.medicareRouteMonths![id]).toBe(first.medicareRouteMonths![id]);
        const delta = authoritativeCheckpointDelta(terminal, first, (a, b) => canonicalSerialize(a) === canonicalSerialize(b));
        expect(Object.keys(delta.records.medicareRouteMonths!.set)).toHaveLength(12);
        expect(Object.keys(delta.records.medicareRouteDueCoverage!.set)).toHaveLength(48);
      }
      return { producer, exporter, consumer, warm, wire, consumerWork: samples[0]! };
    });
    for (const phase of ["producer", "exporter", "consumer", "warm"] as const)
      expect(new Set(cases.map(result => result[phase].full)).size).toBe(1);
    const twelve = cases[1]!, twentyFour = cases[2]!;
    expect(twentyFour.wire.encodedBytes / twelve.wire.encodedBytes).toBeLessThanOrEqual(2.1);
    expect(twentyFour.wire.encodedValues).toBeLessThanOrEqual(twelve.wire.encodedValues * 2.1);
    expect(twentyFour.consumerWork.checkpointRecordChanges!).toBeLessThanOrEqual(twelve.consumerWork.checkpointRecordChanges! * 2.1);
    expect(twentyFour.consumerWork.checkpointIndexNodesVisited!).toBeLessThanOrEqual(twelve.consumerWork.checkpointIndexNodesVisited! * 3);
  }, 60_000);
});
