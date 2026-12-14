import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cashComparison, inspectMonthlyMoney } from "../../../../src/application/monthlyMoney.js";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { domainId } from "../../../../src/identity/index.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../src/funding/index.js";
import { createAuthoritativeState, observeAuthoritativeSourceHistory, requalifyD2SettlementReceiptHistory } from "../../../../src/state/index.js";
import { canonicalSerialize, createInputFingerprint } from "../../../../src/simulation/run.js";
import { exportHouseholdReplayCheckpoints, observeHouseholdForecastSources, replayHouseholdForecastWindow,
  runHouseholdForecastSummary } from "../../../../src/simulation/householdExecution.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact,
  type PortableHouseholdReplayArtifact, type ReplayRestoreMeasurement } from "../../../../src/simulation/r3/replayArtifact.js";
import { compileHouseholdKernel } from "../../../../src/simulation/r3/compiledHousehold.js";
import { restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import { householdWageOriginalDigest, registerHouseholdWageOriginalProvider } from "../../../../src/simulation/d2/integration/householdWages/index.js";
import type { FixedAmortizingLoan } from "../../../../src/simulation/verticalSlice4.js";
import { money, Quantity, Rate, rateConvention, RoundingPolicy, SHARE, USD } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { employerWage } from "../../../fixtures/employerWage.js";
import { bank, household, payable, person, uuid } from "../medicareBank/scenario.js";
import { dayStart, mixedEvidenceRequest, publishedMixedRun, type MixedPortableWorkerInput } from "./mixedPortableWorker.js";

const fixture = publishedMixedRun([13], { variants: true });
const run = fixture.runs[0]!;
const f = fixture.build(run);
const clock = { now: () => 0 };
const forecast = () => runHouseholdForecastSummary({ kernel: f.kernel, runContext: f.context });

afterEach(() => {
  for (const key of Object.keys(fixture.book.controls) as (keyof typeof fixture.book.controls)[]) delete fixture.book.controls[key];
  fixture.book.publishScope(f.context.runId, [run.publication]);
});

function rewrite(artifact: PortableHouseholdReplayArtifact, edit: (encoded: string) => string): PortableHouseholdReplayArtifact {
  const encoded = edit(artifact.encoded);
  expect(encoded).not.toBe(artifact.encoded);
  return { ...artifact, encoded, integrity: createInputFingerprint({ runContext: f.context, openingState: encoded }) };
}

describe("portable mixed Medicare replay", () => {
  const monthlyOracles = [
    ["1500", "1420", "1289.83", "210.17", "1289.83", "80", 2],
    ["80", "0", "0", "80", "0", "80", 0],
    ["3000", "2880", "2800", "200", "2800", "120", 1],
    ["1500", "1500", "1500", "0", "1500", "0", 0],
    ["0", "0", "0", "0", "0", "0", 0],
  ] as const;
  let monthlyBasis: ReturnType<typeof buildMonthlyBasis> | undefined;
  const countMonthReads = () => run.months.reduce((reads, month) => ({
    route: reads.route + month.publishers.meter.route.reads,
    a1: reads.a1 + month.publishers.meter.a1.reads,
    legal: reads.legal + Object.entries(month.publishers.meter)
      .filter(([owner]) => owner !== "route" && owner !== "a1").reduce((sum, [, entry]) => sum + entry.reads, 0),
    native: reads.native + month.meter.ssa.reads + month.meter.medicare.reads,
    expense: reads.expense + month.meter.expense.reads,
    bank: reads.bank + month.meter.bank.reads,
  }), { route: 0, a1: 0, legal: 0, native: 0, expense: 0, bank: 0 });
  const monthlyTimings: { phase: string; ms: number; fullReads: number; freshnessReads: number; lookups: number;
    monthReads: ReturnType<typeof countMonthReads> }[] = [];
  const monthlyMeasure = <T>(phase: string, action: () => T): T => {
    const meter = fixture.book.scopeMeter;
    const { reads, compactReads, lookups } = meter;
    const before = countMonthReads();
    const start = performance.now();
    try { return action(); }
    finally {
      const ms = Math.round(performance.now() - start), after = countMonthReads();
      monthlyTimings.push({ phase, ms, fullReads: meter.reads - reads, freshnessReads: meter.compactReads - compactReads,
        lookups: meter.lookups - lookups, monthReads: { route: after.route - before.route, a1: after.a1 - before.a1,
          legal: after.legal - before.legal, native: after.native - before.native, expense: after.expense - before.expense,
          bank: after.bank - before.bank } });
    }
  };
  function buildMonthlyBasis() {
    const result = forecast(), artifact = createPortableHouseholdReplayArtifact(result, true);
    expect(artifact.version).toBe("household-replay/v4");
    expect(exportHouseholdReplayCheckpoints(result).map(checkpoint => checkpoint.at)).toEqual([dayStart("2027-06-01")]);
    return { result, artifact };
  }
  afterAll(() => {
    console.info("Mixed Medicare monthly, late-selection and terminal-only workloads", {
      phases: monthlyTimings, totalMs: monthlyTimings.reduce((sum, phase) => sum + phase.ms, 0),
    });
  });

  describe("monthly application and worker oracles", () => {
    it.each(monthlyOracles.map((oracle, index) => ({ index, oracle })))("releases exact gross, net and uses for month index $index", ({ index, oracle }) => {
      const { result, artifact } = monthlyBasis ??= monthlyMeasure("produce and export shared monthly basis", buildMonthlyBasis);
      const [gross, net, change, uses, unallocated, deduction, paidUses] = oracle;
      const { point, message } = mixedEvidenceRequest(result, artifact, index);
      const detail = monthlyMeasure(`application month ${index}`, () => inspectMonthlyMoney(point, message.source.model));
      expect(detail).toMatchObject({ income: gross, otherIncome: gross, payroll: "0", employee: "0", deposited: net,
        cashChange: change, otherReceipts: "0", receipts: [], totalUses: uses, denominator: gross, unallocated, additionalFunding: "0",
        withholding: "not_modeled", unreconciled: gross });
      expect(detail.cashUses).toHaveLength(paidUses);
      expect(cashComparison(detail)).toMatchObject({ coherent: true, scale: gross });
      const held = detail.categories.filter(row => row.label === "Medicare premiums deducted from Social Security");
      expect(held).toHaveLength(deduction === "0" ? 0 : 1);
      if (deduction !== "0") {
        const tx = f.qualified[index]!.descriptor.ssa[0]!.eventId;
        expect(held[0]).toMatchObject({ kind: "living", amount: deduction, accountIds: [],
          sourceIds: [`${tx}:leg:${index === 1 ? 0 : 1}`] });
      }
      const response = monthlyMeasure(`worker month ${index}`, () => executeForecastWorkerRequest(message, clock));
      expect(response).toMatchObject({ outcome: "result", sourceIdentityMatched: true, detail });
    }, 30_000);
  });

  it("restores and replays the late sparse checkpoint and admits only its exact worker trace", () => {
    const { result, artifact } = monthlyBasis ??= monthlyMeasure("produce and export shared monthly basis", buildMonthlyBasis);
    monthlyMeasure("late selected window", () => {
      const chosen = result.periods.at(-1)!.period;
      const transported = structuredClone(artifact);
      const cold = restorePortableHouseholdReplayArtifact(transported);
      const resumed = replayHouseholdForecastWindow(cold, chosen);
      expect(canonicalSerialize(resumed.state)).toBe(canonicalSerialize(result.state));
      expect(restorePortableHouseholdReplayArtifact(transported)).toBe(cold);
      expect(canonicalSerialize(replayHouseholdForecastWindow(result, chosen).periods)).toBe(canonicalSerialize(resumed.periods));
      const later = mixedEvidenceRequest(result, transported, 12);
      const meter = fixture.book.scopeMeter;
      const before = meter.reads;
      const readsAtPhase = new Map<string, number>();
      const response = executeForecastWorkerRequest(later.message, { now: () => performance.now() }, progress => {
        if (progress.outcome !== "progress") return;
        readsAtPhase.set(progress.phase, meter.reads - before);
      });
      expect(response).toMatchObject({ outcome: "result", sourceIdentityMatched: true,
        measurements: { restore: { cache: "warm" }, selectedCheckpointIndex: 0, replayPrefixMonths: 0 } });
      // One warm restore and one point release. Counters reuse their basis.
      expect(readsAtPhase.get("restored")).toBe(2);
      expect(readsAtPhase.has("projected")).toBe(true);
      expect(meter.reads - before - readsAtPhase.get("projected")!).toBe(1);
      console.info("Mixed Medicare late monthly worker", JSON.stringify({ fullReads: meter.reads - before,
        readsAtPhase: Object.fromEntries(readsAtPhase), measurements: response.measurements }));
      expect(executeForecastWorkerRequest({ ...later.message, fingerprint: "foreign-trace" }, clock))
        .toMatchObject({ outcome: "error", sourceIdentityMatched: false });
    });
  }, 30_000);

  it("binds the worker's response labels to the original selection and proof before callbacks", () => {
    const { result, artifact } = monthlyBasis ??= monthlyMeasure("produce and export shared monthly basis", buildMonthlyBasis);
    const first = mixedEvidenceRequest(result, artifact, 0);
    const replacement = mixedEvidenceRequest(result, artifact, 1);
    const request = { ...first.message };
    let substituted = false, changedOriginalTrace = false;
    const response = executeForecastWorkerRequest(request, { now() {
      if (!substituted) {
        substituted = true;
        Object.assign(request, replacement.message, { requestId: 2 });
      }
      return 0;
    } }, progress => {
      if (progress.outcome === "progress" && progress.phase === "received") {
        changedOriginalTrace = true;
        Object.assign(first.message.points[0]!.traceRefs[0]!, { traceId: replacement.message.fingerprint });
        Object.assign(first.message.source, { basis: { ...artifact, encoded: "substituted proof" } });
      }
    });
    expect(substituted && changedOriginalTrace).toBe(true);
    expect(response).toMatchObject({ outcome: "result", operation: "monthly_evidence", requestId: 1,
      startIndex: 0, fingerprint: first.message.fingerprint, sourceIdentityMatched: true,
      detail: { income: "1500", deposited: "1420", cashChange: "1289.83" } });
    expect(request.fingerprint).toBe(replacement.message.fingerprint);
  }, 30_000);

  it.each(["proof changed", "source withdrawn"] as const)("refuses monthly release after the final clock: %s", failure => {
    const { result, artifact } = monthlyBasis ??= monthlyMeasure("produce and export shared monthly basis", buildMonthlyBasis);
    const proof = { ...artifact };
    const { message } = mixedEvidenceRequest(result, proof);
    let projected = false, invalidated = false;
    const response = executeForecastWorkerRequest(message, { now() {
      if (projected && !invalidated) {
        invalidated = true;
        if (failure === "proof changed") proof.encoded += " ";
        else fixture.book.controls.expense = () => undefined;
      }
      return 0;
    } }, progress => {
      if (progress.outcome === "progress" && progress.phase === "projected") projected = true;
    });
    expect(invalidated).toBe(true);
    expect(response).toMatchObject({ outcome: "error", operation: message.operation, requestId: message.requestId,
      fingerprint: message.fingerprint, startIndex: message.startIndex, sourceIdentityMatched: false,
      error: "Monthly evidence has missing or mismatched period/source data. Update the forecast and retry." });
    expect(response).not.toHaveProperty("detail");
  }, 30_000);

  it("rejects altered original selection, codec, frontier and terminal evidence with recomputed integrity", () => {
    const artifact = createPortableHouseholdReplayArtifact(forecast());
    const original = f.qualified[1]!.descriptor;
    for (const altered of [
      { ...artifact, version: "household-replay/v3" as const },
      rewrite(artifact, encoded => encoded.replace("d2-medicare-routes/v1", "d2-medicare-routes/v0")),
      rewrite(artifact, encoded => encoded.replaceAll(original.digest, `sha256:${"0".repeat(64)}`)),
      rewrite(artifact, encoded => encoded.replace('"terminalDelta"', '"lostTerminal"')),
      rewrite(artifact, encoded => encoded.replace('"committedThrough"', '"claimedEnd"')),
      rewrite(artifact, encoded => encoded.replace('"terminalExecution"', '"lostRuntime"')),
      rewrite(artifact, encoded => encoded.replaceAll("bank_unfunded", "bank_paid")),
      rewrite(artifact, encoded => encoded.replaceAll('"medicareRouteDueCoverage"', '"lostCoverage"')),
    ]) expect(() => restorePortableHouseholdReplayArtifact(altered)).toThrow(/HOUSEHOLD_REPLAY_BASIS_MISMATCH/);
  }, 30_000);

  it("projects late v4 mortgage evidence from actual loan journals and refuses source loss at worker release", () => {
    const principal = domainId("liability", uuid(9730)), interest = domainId("liability", uuid(9731));
    const primitive = (n: number) => domainId("primitive-instance", uuid(9740 + n));
    const anchor = dayStart("2027-05-26");
    const loan: FixedAmortizingLoan = { id: domainId("loan-contract", uuid(9732)), ownerId: household,
      principalLiabilityId: principal, interestPayableLiabilityId: interest, originalPrincipal: money("100"),
      annualRate: Rate.fromDecimal("0", rateConvention.nominalAnnual(12)), totalPayments: 2,
      rateType: "fixed", paymentFrequency: "monthly", interestConvention: "nominal_annual_12", amortization: "fully_amortizing",
      paymentResetPolicy: "fixed_no_recast", interestCapitalization: "none", partialPaymentPolicy: "all_or_nothing",
      paymentSchedule: { kind: "utc_monthly", anchor, invalidDayPolicy: "skip" },
      fundingPolicy: createFundingPolicy({ id: fundingPolicyId("mixed-mortgage"), orderedSources: [{ kind: "cash_account", accountId: bank(4) }],
        allowPartial: false, insufficientFundsBehavior: "unfunded" }),
      settlementPriority: 1, extraPrincipalPayments: [], postingRounding: RoundingPolicy.currency(2, "half_up"),
      primitiveIds: { schedule: primitive(1), amortization: primitive(2), accrual: primitive(3) } };
    const opening = createAuthoritativeState({ ...f.opening, liabilities: { ...f.opening.liabilities,
      [principal]: { id: principal, balance: money("100") }, [interest]: { id: interest, balance: money("0") },
    } });
    const kernel = compileHouseholdKernel({ ...f.kernel.executable, reconciledOpeningState: opening,
      liabilityInput: { householdId: household, ownerId: person(), baseCurrency: USD, loans: [loan] },
    }, f.context.simulationStart);
    const result = monthlyMeasure("late mortgage producer", () => runHouseholdForecastSummary({ kernel, runContext: f.context }));
    const artifact = monthlyMeasure("late mortgage export", () => createPortableHouseholdReplayArtifact(result));
    expect(artifact.version).toBe("household-replay/v4");
    const { message } = mixedEvidenceRequest(result, artifact, 12);
    const request = { ...message, operation: "mortgage_evidence" as const, liabilityId: principal,
      points: message.points.map(point => ({ ...point, debtBalances: [{ loanId: loan.id,
        principal: { amount: "0", currency: "USD" }, outstandingInterest: { amount: "0", currency: "USD" },
      }] })),
    };
    const mutableRequest = { ...request };
    let replaced = false;
    const response = monthlyMeasure("late mortgage cold worker", () => executeForecastWorkerRequest(mutableRequest, { now: () => performance.now() }, progress => {
      if (progress.outcome === "progress" && progress.phase === "received") {
        replaced = true;
        Object.assign(mutableRequest, message, { liabilityId: interest });
      }
    }));
    expect(replaced).toBe(true);
    console.info("Mixed Medicare late mortgage worker phases", response.measurements);
    expect(response).toMatchObject({ outcome: "result", sourceIdentityMatched: true, operation: "mortgage_evidence",
      liabilityId: principal, startIndex: 12, fingerprint: request.fingerprint,
      measurements: { restore: { cache: "cold" }, selectedCheckpointIndex: 0, replayPrefixMonths: 0 }, window: { status: "current", rows: [{
        openingPrincipal: "50", endingPrincipal: "0", scheduledPrincipalPaid: "50", interestPaid: "0",
        accountIds: [bank(4)], reconciled: true,
      }] } });
    expect(monthlyMeasure("late mortgage withdrawal", () => executeForecastWorkerRequest(request, clock, progress => {
      if (progress.outcome === "progress" && progress.phase === "projected") fixture.book.removeScope(f.context.runId);
    }))).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
  }, 30_000);

  let onWageExclusivity: (() => void) | undefined;
  let payrollBasis: ReturnType<typeof buildPayrollBasis> | undefined;
  function buildPayrollBasis() {
    const accountId = bank(1), employee = person(), incomeId = uuid(9700), wageDate = "2026-06-15";
    const wage = employerWage(f.context, { householdId: household, personId: employee, incomeId, bankAccountId: accountId,
      employerId: "Independent payroll", firstPayday: wageDate, gross: "300", endDate: "2026-07-01",
      withholding: { version: "payroll-withholding/v1", id: uuid(9701), incomeId, ownerId: employee, employerId: "Independent payroll",
        depositAccountId: accountId, jurisdiction: "US:FEDERAL", start: dayStart(wageDate), provenance: "synthetic payroll election",
        userConfirmed: true, calculation: { kind: "fixed", amount: money("70") } } });
    // The employer supplies the same signed paycheck with the shared tax
    // credit account bound in the original stream.
    const published = wage.originalAt(f.kernel.horizon.periods[0]!);
    const original = { ...published, stream: { ...published.stream, payrollTaxCreditAccountId: accountId } };
    const publisherId = "synthetic-mixed-shared-payroll";
    registerHouseholdWageOriginalProvider({ publisherId, readOriginals(query) {
      if (query.sourceId !== original.sourceId || query.context.eventAt !== original.transaction.date) return undefined;
      if (query.context.eventId.startsWith("ssa-exclusivity:")) onWageExclusivity?.();
      return { version: "household-wage-inventory/v1", publisherId, sourceId: original.sourceId, context: query.context,
        checkedAt: query.context.asOf, completeThrough: query.context.dataCutoff, completeness: "complete", originals: [original] };
    } });
    const ref = wage.income.householdWageSource!;
    const income = { ...original.stream, householdWageSource: { ...ref, original: { ...ref.original,
      publisherId, digest: householdWageOriginalDigest(original) } } };
    const position = domainId("position", uuid(9702));
    const sale = restoreHouseholdParticipant({ id: "domain_mechanics", version: "d1b-v1", codec: "domain-mechanics/v1", economicInputs: {
      currency: "USD", holdings: [{ id: position, accountId, kind: "equity", lots: [{ id: "original-lot", acquired: "2020-02-01", quantity: "1", basis: "25" }] }],
      operations: [{ id: "synthetic-sale", at: dayStart("2026-06-23"), order: 1, kind: "sale", amount: "200", quantity: "1", holdingId: position,
        taxFacts: { residenceJurisdictions: [], workJurisdictions: [] }, sourceRefs: ["compiler:canonical:Event:synthetic-sale"] }],
    } });
    const opening = createAuthoritativeState({ ...f.opening, positions: { [position]: { id: position, accountId,
      quantity: Quantity.parse("1", SHARE), price: money("25"), carryingValue: money("25") } } });
    const kernel = compileHouseholdKernel({ ...f.kernel.executable, reconciledOpeningState: opening, participants: [f.participant, sale],
      cashFlowInput: { householdId: household, ownerId: employee, baseCurrency: USD, cashAccountId: accountId,
        expensePayableLiabilityId: payable("part_a"), incomes: [income], expenses: [], events: [] } }, f.context.simulationStart);
    const result = monthlyMeasure("payroll and sale producer", () => runHouseholdForecastSummary({ kernel, runContext: f.context }));
    const artifact = monthlyMeasure("payroll and sale export", () => createPortableHouseholdReplayArtifact(result));
    return { result, artifact, original, accountId, incomeId };
  }

  it("preserves actual payroll withholding and independent investment sale receipts in monthly evidence", () => {
    const started = performance.now();
    const { result, artifact, original, accountId, incomeId } = payrollBasis ??= buildPayrollBasis();
    const { point, message } = mixedEvidenceRequest(result, artifact);
    const detail = monthlyMeasure("payroll and sale cold application reader", () => inspectMonthlyMoney(point, message.source.model));
    expect(detail).toMatchObject({ income: "1800", otherIncome: "1500", payroll: "300", deposited: "1650", cashChange: "1719.83",
      otherReceipts: "200", denominator: "300", totalUses: "280.17", unallocated: "19.83", additionalFunding: "0", unreconciled: "1730",
      withholdingAmount: "70", employee: "0", basis: "gross_payroll",
      receipts: [{ id: "domain:synthetic-sale:disposition:leg:0", amount: "200", label: "Investment sale proceeds", accountId }],
    });
    expect(detail.categories.find(row => row.label === "Payroll withholding")).toMatchObject({ amount: "70", incomeIds: [incomeId],
      sourceIds: [`${original.transaction.id}:leg:0`] });
    expect(detail.cashUses).toHaveLength(2);
    const response = monthlyMeasure("payroll and sale warm worker", () => executeForecastWorkerRequest(message, { now: () => performance.now() }));
    expect(response).toMatchObject({ outcome: "result", sourceIdentityMatched: true, detail });
    console.info("Mixed Medicare payroll and sale combined workload", { combinedMs: performance.now() - started, worker: response.measurements });
  }, 30_000);

  it.each([false, true])("refuses a stale resumed prefix after a preparation publisher callback (performance observer %s)", observed => {
    const { result, artifact } = payrollBasis ??= buildPayrollBasis();
    const basis = monthlyMeasure("resumed callback basis", () => restorePortableHouseholdReplayArtifact(artifact));
    const chosen = result.periods.at(-1)!.period;
    expect(exportHouseholdReplayCheckpoints(basis).map(checkpoint => checkpoint.at)).toEqual([chosen.start]);
    const opening = canonicalSerialize(basis.replay.kernel.executable.reconciledOpeningState);
    let callbackReached = false, replayExecuted = false, postCallbackSelectedReads = 0;
    const withdrawnEvent = f.qualified[0]!.descriptor.ssa[0]!.eventId;
    fixture.book.controls.nativeObservation = (_kind, context) => {
      if (callbackReached && context.eventAt >= chosen.start) postCallbackSelectedReads++;
    };
    onWageExclusivity = () => {
      callbackReached = true;
      fixture.book.controls.medicare = inventory => inventory.event.eventId === withdrawnEvent ? undefined : inventory;
    };
    try {
      const observer = observed ? { clock, sink: { record() {} }, context: {
        runId: f.context.runId, dataClassification: "synthetic" as const, modelCounts: {},
        executionLocation: "local_node" as const, cacheState: "not_applicable" as const,
      } } : undefined;
      expect(() => monthlyMeasure("resumed prefix refusal", () => replayHouseholdForecastWindow(basis, chosen, observer, phase => {
        if (phase === "replay_executed") replayExecuted = true;
      }))).toThrow(/native Medicare|original reader|independently qualified/i);
      expect(callbackReached).toBe(true);
      expect(replayExecuted).toBe(false);
      expect(postCallbackSelectedReads).toBe(0);
      expect(canonicalSerialize(basis.replay.kernel.executable.reconciledOpeningState)).toBe(opening);
    } finally { onWageExclusivity = undefined; }
  }, 30_000);

  let incompleteBasis: ReturnType<typeof buildIncompleteBasis> | undefined;
  function buildIncompleteBasis() {
    const initial = fixture.book.scopeMeter.compactReads;
    fixture.book.controls.runScopeFreshness = (reply, count) => count === initial + 4 ? undefined : reply;
    const result = forecast();
    expect(result.stoppedAt).toBe(dayStart("2026-07-01"));
    expect(result.reachedThrough).toBe(result.stoppedAt);
    expect(result.periods).toHaveLength(1);
    expect(exportHouseholdReplayCheckpoints(result)).toHaveLength(0);
    delete fixture.book.controls.runScopeFreshness;
    return { result, artifact: createPortableHouseholdReplayArtifact(result) };
  }

  it("publishes terminal-only evidence for the exact one-period committed prefix", () => {
    incompleteBasis = monthlyMeasure("incomplete prefix producer and export", buildIncompleteBasis);
  });

  it("retains the full scope on an incomplete prefix with terminal-only replay", () => {
    const started = performance.now();
    const { result, artifact } = incompleteBasis ??= monthlyMeasure("incomplete prefix producer and export", buildIncompleteBasis);
    const samples: ReplayRestoreMeasurement[] = [];
    const restored = monthlyMeasure("incomplete prefix cold restore", () => restorePortableHouseholdReplayArtifact(artifact, {
      now: () => performance.now(), record: measurement => samples.push(measurement),
    }));
    expect(restored.periods).toHaveLength(1);
    expect(canonicalSerialize(monthlyMeasure("incomplete prefix selected replay", () =>
      replayHouseholdForecastWindow(restored, result.periods[0]!.period)).state)).toBe(canonicalSerialize(result.state));
    console.info("Mixed Medicare terminal-only restore and replay workload", { combinedMs: performance.now() - started, restore: samples[0] });
  });

  it("refuses release if the original one-period prefix loses its configured scope", () => {
    const { artifact } = incompleteBasis ??= monthlyMeasure("incomplete prefix producer and export", buildIncompleteBasis);
    fixture.book.publishScope(f.context.runId, [{ ...run.publication,
      selection: { ...run.publication.selection, months: run.publication.selection.months.slice(0, 1) } }]);
    monthlyMeasure("incomplete prefix stale release", () =>
      expect(() => restorePortableHouseholdReplayArtifact(artifact)).toThrow(/BASIS_MISMATCH/));
  });

  let emptyBasis: ReturnType<typeof buildEmptyBasis> | undefined;
  function buildEmptyBasis() {
    const initial = fixture.book.scopeMeter.compactReads;
    fixture.book.controls.runScopeFreshness = (reply, count) => count === initial + 3 ? undefined : reply;
    const stopped = forecast();
    expect(stopped.stoppedAt).toBe(f.context.simulationStart);
    expect(stopped.periods).toEqual([]);
    expect(stopped.state.medicareRouteDueCoverage).toBeUndefined();
    delete fixture.book.controls.runScopeFreshness;
    return { stopped, artifact: createPortableHouseholdReplayArtifact(stopped) };
  }

  it("publishes terminal-only evidence for the zero-commit boundary", () => {
    emptyBasis = monthlyMeasure("zero-commit producer and export", buildEmptyBasis);
  });

  it("keeps the zero-commit boundary source-qualified through terminal-only replay", () => {
    const { artifact } = emptyBasis ??= monthlyMeasure("zero-commit producer and export", buildEmptyBasis);
    monthlyMeasure("zero-commit cold restore", () => expect(restorePortableHouseholdReplayArtifact(artifact).periods).toEqual([]));
  });

  it("refuses zero-commit state and replay release after scope withdrawal", () => {
    const { stopped, artifact } = emptyBasis ??= monthlyMeasure("zero-commit producer and export", buildEmptyBasis);
    fixture.book.removeScope(f.context.runId);
    monthlyMeasure("zero-commit stale state and replay release", () => {
      expect(() => observeAuthoritativeSourceHistory(stopped.state, f.context)).toThrow(/scope changed/);
      expect(() => requalifyD2SettlementReceiptHistory(stopped.state, f.context)).toThrow(/scope changed/);
      expect(() => restorePortableHouseholdReplayArtifact(artifact)).toThrow(/BASIS_MISMATCH/);
    });
  });

  it("refuses stale evidence after restore, replay, application and worker release callbacks", () => {
    const { result } = monthlyBasis ??= monthlyMeasure("produce and export shared monthly basis", buildMonthlyBasis);
    const artifact = monthlyMeasure("callback witness export", () => createPortableHouseholdReplayArtifact(result, true));
    const { point, message } = mixedEvidenceRequest(result, artifact);
    const warm = monthlyMeasure("callback witness warm restore", () => restoreHouseholdForecastEvidence(artifact, message.source.model));
    expect(monthlyMeasure("callback witness worker", () => executeForecastWorkerRequest(message, clock))).toMatchObject({ outcome: "result" });
    let projected = false;
    const refused = monthlyMeasure("callback witness Medicare withdrawal", () => executeForecastWorkerRequest(message, clock, progress => {
      if (progress.outcome === "progress" && progress.phase === "projected") {
        projected = true;
        fixture.book.controls.medicare = () => undefined;
      }
    }));
    expect(projected).toBe(true);
    expect(refused).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
    expect(refused).not.toHaveProperty("detail");
    expect(() => observeHouseholdForecastSources(warm)).toThrow();
    delete fixture.book.controls.medicare;
    let withdrewExpense = false;
    expect(() => monthlyMeasure("callback witness expense withdrawal", () => inspectMonthlyMoney(point, message.source.model, { ...clock, record() {}, phase(value) {
      if (value === "replay_cached") {
        withdrewExpense = true;
        fixture.book.controls.expense = () => undefined;
      }
    } }))).toThrow();
    expect(withdrewExpense).toBe(true);
    delete fixture.book.controls.expense;
    const cold = structuredClone(artifact);
    let withdrewFreshness = false;
    expect(() => monthlyMeasure("callback witness cold freshness withdrawal", () => restorePortableHouseholdReplayArtifact(cold, { ...clock, record() {
      withdrewFreshness = true;
      fixture.book.controls.runScopeFreshness = () => undefined;
    } }))).toThrow(/BASIS_MISMATCH/);
    expect(withdrewFreshness).toBe(true);
  }, 30_000);

  let portableWitness: ReturnType<typeof portableWitnessForChild> | undefined;
  function portableWitnessForChild() {
    const { result } = monthlyBasis ??= monthlyMeasure("produce and export shared monthly basis", buildMonthlyBasis);
    const artifact = monthlyMeasure("portable parent export", () => createPortableHouseholdReplayArtifact(result));
    const selected = result.periods.at(-1)!.period;
    const { message } = mixedEvidenceRequest(result, artifact, 12);
    const { basis, ...source } = message.source;
    expect(basis).toBe(artifact);
    return { artifact, selected, message: { ...message, source },
      expected: monthlyMeasure("portable parent selected replay", () => replayHouseholdForecastWindow(result, selected)) };
  }

  it.each([
    { label: "independently published", source: true, revoke: false },
    { label: "missing", source: false, revoke: false },
    { label: "withdrawn after projection", source: true, revoke: true },
  ])("observes $label originals in a fresh process", ({ label, source, revoke }) => {
    const started = performance.now();
    const { artifact, selected, message, expected } = portableWitness ??= portableWitnessForChild();
    const directory = mkdtempSync(join(tmpdir(), "pfm-mixed-medicare-"));
    try {
      const path = join(directory, "request.json");
      writeFileSync(path, JSON.stringify({ count: 13, source, revoke, artifact, selected, message } satisfies MixedPortableWorkerInput));
      const beforeChild = performance.now();
      const child = monthlyMeasure(`portable child ${label}`, () => spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("./mixedPortableWorker.ts", import.meta.url))], {
        env: { ...process.env, PFM_MIXED_MEDICARE_PAYLOAD: path }, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
        timeout: Math.max(1, 30_000 - Math.ceil(performance.now() - started)),
      }));
      console.info("Mixed Medicare portable parent and child", { label, parentMs: beforeChild - started, combinedMs: performance.now() - started });
      expect(child.status, `${child.error?.message ?? ""}\n${child.stderr}`).toBe(0);
      const response = JSON.parse(child.stdout) as { readonly timings: unknown; readonly worker?: { readonly measurements?: unknown } };
      console.info("Mixed Medicare portable child phases", { label, timings: response.timings, worker: response.worker?.measurements });
      if (source && !revoke) expect(response).toMatchObject({ projected: true, worker: { outcome: "result", sourceIdentityMatched: true,
        measurements: { restore: { cache: "cold" }, selectedCheckpointIndex: 0, replayPrefixMonths: 0 },
        detail: { income: "3000", deposited: "2880", otherReceipts: "0" } },
        state: canonicalSerialize(expected.state), periods: canonicalSerialize(expected.periods) });
      else expect(response).toMatchObject({ projected: revoke, worker: { outcome: "error", sourceIdentityMatched: false },
        rejected: true, replayError: expect.stringMatching(/HOUSEHOLD_REPLAY_BASIS_MISMATCH/) });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 30_000);
});
