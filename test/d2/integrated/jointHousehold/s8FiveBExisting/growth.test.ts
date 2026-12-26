import { serialize } from "node:v8";
import { expect, it } from "vitest";
import { boundedEvidencePoints, householdEvidenceProof } from "../../../../../src/application/mortgageChartData.js";
import { forecastTransportCounters } from "../../../../../src/application/performance.js";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { replayHouseholdForecastWindow } from "../../../../../src/simulation/householdExecution.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import { money } from "../../../../../src/values/index.js";
import { uuid } from "../../medicareBank/scenario.js";
import { bytes, family } from "./household.js";
import { scenario } from "./scenario.js";
import { fresh } from "./worker.js";

const counts = [
  [1, "1165.56"], [12, "8890.97"], [24, "17318.69"],
] as const;

it("bounds the worker and portable journal for 1, 12 and 24 independent benefit installments", () => {
  const samples = counts.map(([months, closing]) => {
    const f = scenario(`growth-${months}`, uuid(8790 + months), { months, ssa: false, treasury: false, measure: true });
    const response = executeForecastWorkerRequest(f.message, { now: () => 0 });
    if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
    const { result } = response;
    expect(result.points).toHaveLength(months);
    expect(result.points.at(-1)?.cash).toEqual({ currency: "USD", amount: closing });
    expect(result.points.map(row => row.benefitIncome?.map(benefit => [benefit.deposited.amount, benefit.withheld.amount])))
      .toEqual(Array.from({ length: months }, () => [["702.31", "37.16"]]));
    const basis = householdEvidenceProof(result.points);
    if (!basis) throw new Error("Missing portable pension evidence");
    const transport = forecastTransportCounters(result);
    expect(transport.sharedReplayProofCount).toBe(1);
    expect(basis.encoded).not.toContain('"confirmations"');
    const baseline = f.work.snapshot();
    f.work.reset();
    const portable = JSON.parse(JSON.stringify(basis));
    const cold = restoreHouseholdForecastEvidence(portable, f.model);
    const coldReads = f.work.snapshot();
    f.work.reset();
    expect(restoreHouseholdForecastEvidence(portable, f.model)).toBe(cold);
    const warmReads = f.work.snapshot();
    const selection = { operation: "monthly_evidence" as const, startIndex: months - 1, liabilityId: "" };
    const window = boundedEvidencePoints(result, selection);
    const fingerprint = window.points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
    const child = fresh({ mode: "available", cohort: `growth-${months}`, request: {
      ...selection, requestId: 2, points: window.points, fingerprint, source: { model: f.model, basis: window.basis,
        ...(result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: result.diagnosticCatalogs }) },
    } });
    expect(child.response).toMatchObject({ outcome: "result", fingerprint, sourceIdentityMatched: true,
      ownership: "transported_source", measurements: { restore: { cache: "cold" } },
      detail: { benefitWithholding: "37.16", benefits: [expect.objectContaining({ deposited: "702.31" })] } });
    const freshColdReads = child.observations;
    const terminal = replayHouseholdForecastWindow(cold, f.periods.at(-1)!);
    expect(terminal.periods[0]?.cash).toEqual(money(closing));
    expect(Object.values(terminal.state.d2PostedTransactions ?? {}).filter(proof => proof.transaction.type === "pension_income")).toHaveLength(months);
    expect(terminal.state.accounts[family.personal]?.cash).toEqual(money("42.06"));
    if (months === 24) {
      const sparse = replayHouseholdForecastWindow(cold, f.periods[12]!);
      expect(sparse.periods[0]?.cash).toEqual(money("9593.28"));
      expect(Object.values(sparse.state.d2PostedTransactions ?? {}).filter(proof => proof.transaction.type === "pension_income")).toHaveLength(13);
    }
    for (const phase of [baseline, coldReads, warmReads, freshColdReads]) {
      for (const role of ["plan", "legal"]) {
        const row = phase[`pension:${role}`]!;
        expect(row.uniqueBooks).toBe(1);
        expect(row.immutableBytesRead).toBe(row.reads * row.uniqueBookBytes);
        expect(row.returnedBytes).toBeGreaterThan(row.immutableBytesRead);
      }
      for (const role of ["bank", "history"]) {
        const row = phase[`pension:${role}`]!;
        expect(row.seeds).toBe(phase === baseline || phase === freshColdReads ? 1 : 0);
        expect(row.installments).toBeGreaterThanOrEqual(months);
        expect(row.frontiers).toBeGreaterThan(0);
        expect(row.reads).toBe(row.seeds + row.installments + row.frontiers);
        expect(row.immutableBytesRead).toBeGreaterThanOrEqual(row.uniqueBookBytes);
        expect(row.returnedBytes).toBeGreaterThan(row.immutableBytesRead);
      }
    }
    const journal = terminal.state.d2PostedTransactions ?? {};
    const measurements = {
      baseline, coldReads, warmReads, freshColdReads, workerRequestBytes: serialize(f.message).byteLength,
      workerResponseBytes: serialize(response).byteLength, archiveBytes: Buffer.byteLength(JSON.stringify(basis)),
      monthlyRequestBytes: child.requestBytes, monthlyResponseBytes: child.responseBytes,
      retainedJournalProofBytes: bytes(journal), retainedClaimBytes: bytes(terminal.state.obligations),
      retainedIdentityBytes: bytes(terminal.state.identities),
    };
    console.info("Cedar pension source and transport bytes", { months, ...measurements });
    return measurements;
  });
  const [, twelve, twentyFour] = samples;
  for (const field of ["workerRequestBytes", "workerResponseBytes", "monthlyRequestBytes", "monthlyResponseBytes", "archiveBytes",
    "retainedJournalProofBytes", "retainedClaimBytes", "retainedIdentityBytes"] as const)
    expect(twentyFour![field], field).toBeLessThanOrEqual(twelve![field] * 2.5);
  for (const phase of ["baseline", "coldReads", "warmReads", "freshColdReads"] as const) {
    for (const [role, row] of Object.entries(twelve![phase])) {
      const larger = twentyFour![phase][role]!;
      // Keep the existing 2.5x allowance for a doubled horizon. Evaluate
      // both totals independently so one failure cannot mask other roles.
      for (const metric of ["reads", "uniqueBookBytes", "returnedBytes", "immutableBytesRead"] as const) {
        expect.soft(larger[metric], `${phase} ${role} ${metric} (12m ${row[metric]}, 24m ${larger[metric]})`)
          .toBeLessThanOrEqual(row[metric] * 2.5);
      }
    }
  }
}, 45_000);
