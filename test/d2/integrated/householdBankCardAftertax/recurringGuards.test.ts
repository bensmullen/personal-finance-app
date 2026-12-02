import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PerformanceObserver } from "../../../../src/diagnostics/index.js";
import { createAuthoritativeState, householdPayrollHealthPostingEvidence } from "../../../../src/state/index.js";
import { replayHouseholdForecastWindow, runHouseholdKernel, type HouseholdKernelParticipant } from "../../../../src/simulation/householdExecution.js";
import { attachAftertaxPremiums, qualifyPremiumGuardPayrollRows } from "../../../../src/simulation/d2/integration/aftertaxPremiums/index.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { portableHouseholdParticipant, restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import { runCompiledHouseholdProjection as runReferenceWages } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { SummaryOperationSink } from "../../../../src/simulation/r3/summarySink.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { civilDate, instant, utcMonthlyPeriods } from "../../../../src/time/index.js";
import { decimal, money, USD } from "../../../../src/values/index.js";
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
const sourceRefusal = "Independent economic ORIGINAL missing, amended, withdrawn or journal changed";

describe("#148 recurring premium and elected wage overlap guard", () => {
  it("admits the final event-local confirmation and rejects alteration of its derived traces", () => {
    const fixture = recurringFixture(1), { premium } = fixture.pairs[0]!;
    const base = fixture.kernel.executable.cashFlowInput!;
    const args = { kernel: fixture.kernel, runContext: fixture.runContext, request: premium.request,
      asOf: civilDate(fixture.runContext.asOf.slice(0, 10)), representations: [] };
    expect(base.expenses).toHaveLength(1);
    const accepted = attachAftertaxPremiums({ ...args, confirmed: [premium.confirmation] });
    expect(accepted.admittedOperationIds).toEqual([premium.confirmation.proposal.operationId]);
    const proposal = { ...premium.confirmation.proposal, traceRefs: [...premium.confirmation.proposal.traceRefs].reverse() };
    const denied = attachAftertaxPremiums({ ...args, confirmed: [{ ...premium.confirmation, proposal }] });
    expect(denied.admittedOperationIds).toEqual([]);
    expect(denied.diagnostics).toContainEqual(expect.objectContaining({
      missingFacts: [expect.stringContaining("CONFIRMED_QUOTE_REQUIRED")],
    }));
  });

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
      expect(result.state.accounts[ids.bank]!.cash.equals(money("10000").plus(money("399.63").times(decimal(String(count)))))).toBe(true);
      expect(result.state.accounts[ids.bank]!.ownerId).toBe(ids.household);
      const proofs = result.state.d2PostedTransactions!;
      expect(Object.keys(proofs)).toHaveLength(count * 2);
      expect(result.state.identities.generatedOccurrenceKeys).toHaveLength(count * 2);
      const transactions = new Map(result.periods.flatMap(period => period.transactions.map(tx => [tx.id, tx] as const)));
      expect(transactions.size).toBe(count * 3);
      expect(result.state.identities.settlementIds).toHaveLength(count);
      for (const { premium, wage, creditId, claimId } of fixture.pairs) {
        const expense = premium.original;
        for (const journal of [expense.recognition, expense.settlement, wage.transaction]) {
          expect(canonicalSerialize(transactions.get(journal.id))).toBe(canonicalSerialize(journal));
          const signed = journal.legs.reduce((total, leg) => leg.posting === "debit"
            ? total.plus(leg.amount) : total.minus(leg.amount), money("0"));
          expect(signed.isZero()).toBe(true);
        }
        expect(canonicalSerialize(proofs[expense.settlement.id]?.transaction)).toBe(canonicalSerialize(expense.settlement));
        expect(canonicalSerialize(proofs[wage.transaction.id]?.transaction)).toBe(canonicalSerialize(wage.transaction));
        expect(proofs[expense.settlement.id]?.registration.personId).toBe(expense.context.personId);
        expect(proofs[wage.transaction.id]?.registration.personId).toBe(wage.personId);
        expect(result.state.identities.postedTransactionIds).toContain(expense.recognition.id);
        expect(result.state.identities.generatedOccurrenceKeys).toEqual(expect.arrayContaining([expense.occurrenceId, wage.occurrenceId]));
        expect(result.state.identities.settlementIds).toContain(expense.context.eventId);
        const claim = result.state.obligations[expense.claimId]!;
        expect(claim).toMatchObject({ id: expense.claimId, economicOwnerId: expense.context.personId,
          balanceEntityId: premium.confirmation.payable.liabilityId, recognizedAt: expense.context.eventAt });
        expect(claim.originalAmount.equals(money("300.37")) && claim.outstandingAmount.isZero()).toBe(true);
        const deduction = householdPayrollHealthPostingEvidence(proofs[wage.transaction.id]!, fixture.runContext)!.deduction;
        expect(deduction.gross.equals(money("1000"))).toBe(true);
        expect(deduction.employeeAmount.equals(money("200"))).toBe(true);
        expect(deduction.employerAmount.equals(money("100"))).toBe(true);
        expect(deduction.deductionInventory).toEqual([claimId]);
        expect(deduction.withholding).toHaveLength(1);
        expect(deduction.withholding[0]!.jurisdiction).toBe("US:FEDERAL");
        expect(deduction.withholding[0]!.amount.equals(money("100"))).toBe(true);
        expect(deduction.appliedJurisdictionWageBases).toHaveLength(4);
        expect(deduction.appliedJurisdictionWageBases.every(base => base.before.equals(money("1000")) &&
          base.exclusion.equals(money("200")) && base.after.equals(money("800")))).toBe(true);
        const yearCount = fixture.pairs.filter(pair => pair.creditId === creditId).length;
        expect(result.state.positions[creditId]!.carryingValue.equals(money(String(yearCount * 100)))).toBe(true);
      }
      const analyticalPriorDispatch = {
        preparations: count * result.periods.length,
        observations: count * counters["participant.cash_flow.operations"]!,
        payrollOriginalQualifications: count * count + count * (count - 1) / 2,
      };
      expect(counters.premiumGuardPreparations).toBe(count);
      expect(counters.premiumGuardObservations).toBe(count);
      expect(counters.premiumPayrollRowsQualified).toBe(count);
      expect(counters.premiumPayrollHistoryCandidates).toBe(0);
      for (const name of ["premiumGuardGroupPreparations", "premiumGuardGroupObservations",
        "premiumGuardDateIndexVisits", "premiumPayrollHistoryScopeLookups"])
        expect(counters[name]!, name).toBeGreaterThanOrEqual(count);
      const outward: Record<string, SourceWork> = {};
      if (count >= 12) expect(counters.premiumPayrollHistoryIndexVisits).toBeGreaterThan(0);
      for (const family of ["premium", "wage", "payrollHealth", "premiumBank", "wageBank"]) {
        const total = work[family]!, internal = beforeRelease![family]!;
        expect(internal.count).toBeGreaterThanOrEqual(count);
        expect(internal.consumedEnvelopeBytes).toBeGreaterThan(0);
        outward[family] = { count: total.count - internal.count, bytes: total.bytes - internal.bytes,
          consumedEnvelopeBytes: total.consumedEnvelopeBytes - internal.consumedEnvelopeBytes };
        expect(outward[family]!.count).toBeGreaterThanOrEqual(count);
        expect(outward[family]!.consumedEnvelopeBytes).toBeGreaterThan(0);
      }
      console.info("C1 recurring guard work", JSON.stringify({ count, analyticalPriorDispatch, counters, internal: beforeRelease, outward }));
      return { counters, internal: beforeRelease!, outward };
    });
    const twelve = runs[1]!, twentyFour = runs[2]!;
    for (const name of ["premiumGuardPreparations", "premiumGuardObservations", "premiumGuardGroupPreparations",
      "premiumGuardGroupObservations", "premiumPayrollRowsQualified", "premiumGuardDateIndexVisits",
      "premiumPayrollHistoryScopeLookups", "premiumPayrollHistoryIndexVisits"]) {
      expect(twentyFour.counters[name]!, name).toBeLessThanOrEqual(twelve.counters[name]! * (name.endsWith("IndexVisits") ? 3 : 2.5));
    }
    for (const scope of ["internal", "outward"] as const) {
      for (const [family, work] of Object.entries(twentyFour[scope])) {
        const baseline = twelve[scope][family]!;
        for (const metric of ["count", "bytes", "consumedEnvelopeBytes"] as const)
          expect(work[metric], `${scope} ${family} ${metric}`).toBeLessThanOrEqual(baseline[metric] * 2.5);
      }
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

  it.each(["income_before_expense", "expense_before_income"] as const)("rolls back a same-instant overlap with %s", sameInstantCashFlowOrder => {
    const fixture = recurringFixture(1, { overlap: "plan-member", sameInstantCashFlowOrder });
    const result = runHouseholdKernel(fixture);
    expect(result.status).toBe("incomplete");
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ message: "DUPLICATE_PREMIUM_PAYROLL_ROUTE" }));
    expect(canonicalSerialize(result.state)).toBe(canonicalSerialize(fixture.opening));
  });

  it("qualifies a distinct member and defers a withdrawn future original until its own event", () => {
    const fixture = recurringFixture(2, { overlap: "plan-unrelated" });
    expect(runHouseholdKernel(fixture).status).toBe("completed");
    faults.premium = "premium:1";
    const result = runHouseholdKernel(fixture);
    expect(result.status).toBe("incomplete");
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ message: "PREMIUM_ORIGINAL_UNAVAILABLE" }));
    expect(Object.keys(result.state.d2PostedTransactions!)).toHaveLength(2);
    expect(result.state.d2PostedTransactions?.[fixture.pairs[0]!.wage.transaction.id]).toBeDefined();
    const artifact = createPortableHouseholdReplayArtifact(result);
    const restored = restorePortableHouseholdReplayArtifact(artifact);
    const prefix = result.periods.at(-1)!.period;
    expect(canonicalSerialize(replayHouseholdForecastWindow(restored, prefix).state)).toBe(canonicalSerialize(result.state));
    faults.changedPremium = "premium:0";
    expect(() => replayHouseholdForecastWindow(result, prefix)).toThrow(sourceRefusal);
    expect(() => restorePortableHouseholdReplayArtifact({ ...artifact })).toThrow("HOUSEHOLD_REPLAY_BASIS_MISMATCH");
    delete faults.changedPremium;
    faults.wage = "wage:0";
    expect(() => replayHouseholdForecastWindow(restored, prefix)).toThrow(sourceRefusal);
  });

  it("requalifies the actual elected row and its canonical posting before guard dispatch", () => {
    const fixture = recurringFixture(1);
    const completed = runHouseholdKernel({ ...fixture, resultTier: "detail" });
    expect(completed.status).toBe("completed");
    const period = completed.periods.find(value => value.cashFlow?.payrollWithholding?.length)!;
    const row = period.cashFlow!.payrollWithholding![0]!;
    const observation = { context: fixture.runContext, postingProofs: completed.state.d2PostedTransactions };
    const payrollFacts = { summary: { evidence: new SummaryOperationSink(USD).snapshot(),
      cash: { ...period.cashFlow!, constraintOutcomes: [], liquidityShortfalls: [], diagnostics: [] } } };
    expect(qualifyPremiumGuardPayrollRows(payrollFacts, observation, () => {})).toHaveLength(1);
    expect(() => qualifyPremiumGuardPayrollRows(payrollFacts, { ...observation, postingProofs: {} }, () => {}))
      .toThrow("PAYROLL_POSTING_UNAVAILABLE");
    faults.health = row.healthDeduction!.source.sourceId;
    expect(() => qualifyPremiumGuardPayrollRows(payrollFacts, observation, () => {})).toThrow(sourceRefusal);
    const denied = runHouseholdKernel(fixture);
    expect(denied.status).toBe("incomplete");
    expect(JSON.stringify(denied.diagnostics)).toContain("HOUSEHOLD_PAYROLL_HEALTH_SOURCE_INCOMPLETE");
    expect(canonicalSerialize(denied.state)).toBe(canonicalSerialize(fixture.opening));
  });

  it("rejects a changed original in the selected window after warm and cold admission", () => {
    const fixture = recurringFixture(2), completed = runHouseholdKernel(fixture);
    expect(completed.status).toBe("completed");
    const selected = fixture.pairs[1]!.premium.original.period;
    const artifact = createPortableHouseholdReplayArtifact(completed);
    const cold = restorePortableHouseholdReplayArtifact(artifact);
    const warm = restorePortableHouseholdReplayArtifact(artifact);
    expect(replayHouseholdForecastWindow(cold, selected).status).toBe("completed");
    expect(canonicalSerialize(replayHouseholdForecastWindow(warm, selected).state)).toBe(canonicalSerialize(completed.state));
    faults.changedPremium = "premium:1";
    expect(() => replayHouseholdForecastWindow(warm, selected)).toThrow(sourceRefusal);
    expect(() => restorePortableHouseholdReplayArtifact(artifact)).toThrow("HOUSEHOLD_REPLAY_BASIS_MISMATCH");
    expect(() => restorePortableHouseholdReplayArtifact({ ...artifact })).toThrow("HOUSEHOLD_REPLAY_BASIS_MISMATCH");
  });

  it("finds a canonical composite wage at due preparation from cold opening history", () => {
    const fixture = recurringFixture(1, { overlap: "coverage-member" });
    const cash = fixture.kernel.executable.cashFlowInput!;
    const wageOnly = runHouseholdKernel({ ...fixture, overlay: { cashFlowInput: { ...cash, expenses: [] }, participants: [] } });
    expect(wageOnly.status, JSON.stringify(wageOnly.diagnostics)).toBe("completed");
    expect(Object.keys(wageOnly.state.d2PostedTransactions!)).toEqual([fixture.pairs[0]!.wage.transaction.id]);
    const cold = createAuthoritativeState({ ...wageOnly.state, d2PostedTransactions: { ...wageOnly.state.d2PostedTransactions } });
    const { observer, counters } = countersFor(fixture);
    const denied = runHouseholdKernel({ ...fixture, overlay: { reconciledOpeningState: cold, cashFlowInput: { ...cash, incomes: [] } } }, observer);
    expect(denied.status).toBe("incomplete");
    expect(denied.diagnostics).toContainEqual(expect.objectContaining({ message: "DUPLICATE_PREMIUM_PAYROLL_ROUTE" }));
    expect(counters.premiumPayrollHistoryCandidates).toBe(1);
    expect(counters.premiumPayrollHistoryIndexVisits).toBeGreaterThan(0);
    expect(counters.premiumPayrollRowsQualified).toBeUndefined();
    expect(canonicalSerialize(denied.state)).toBe(canonicalSerialize(cold));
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
    for (const incomplete of [false, true]) {
      const fixture = recurringFixture(2), { observer } = countersFor(fixture);
      if (incomplete) faults.premium = "premium:1";
      const baseline = runHouseholdKernel({ ...fixture, resultTier: "detail" });
      expect(baseline.status).toBe(incomplete ? "incomplete" : "completed");
      expect(Object.keys(baseline.state.d2PostedTransactions!)).toHaveLength(incomplete ? 2 : 4);
      let callbackRan = false;
      expect(() => runHouseholdKernel({ ...fixture, resultTier: "detail" }, {
        ...observer, sink: { record: () => { callbackRan = true; faults.changedPremium = "premium:0"; } },
      })).toThrow(sourceRefusal);
      expect(callbackRan).toBe(true);
      expect(fixture.opening.d2PostedTransactions).toBeUndefined();
    }
  });

  it.each([
    ["earlier", "grouped"], ["later", "grouped"], ["earlier", "external"], ["later", "external"],
  ] as const)("rejects a restored guard moved %s at its signed due period with %s dispatch", (direction, dispatch) => {
    const fixture = recurringFixture(2);
    const [first, second] = fixture.kernel.executable.participants!;
    const { wage, premium } = fixture.pairs[0]!;
    const original = premium.original, due = fixture.pairs[1]!.premium.original;
    const sourceId = due.witness.original.sourceId;
    const eventAt = direction === "earlier" ? original.context.eventAt : instant("2026-04-20T00:00:00.000Z");
    const portable = portableHouseholdParticipant(second!);
    const binding = portable.economicInputs as { context: typeof due.context };
    const forged = restoreHouseholdParticipant({ ...portable, economicInputs: { ...binding,
      context: { ...binding.context, eventAt, eventId: binding.context.eventId.replace(due.context.eventAt, eventAt) } } });
    expect(forged.id).toBe(second!.id);

    faults.premium = sourceId;
    const prefix = runHouseholdKernel({ ...fixture, resultTier: "detail" });
    delete faults.premium;
    expect(prefix.stoppedAt).toBe(due.period.start);
    expect(prefix.diagnostics).toContainEqual(expect.objectContaining({ message: "PREMIUM_ORIGINAL_UNAVAILABLE" }));

    const attempts: { sourceId: string; eventAt: typeof eventAt }[] = [];
    faults.onPremiumRead = (sourceId, eventAt) => { attempts.push({ sourceId, eventAt }); };
    const { observer, counters } = countersFor(fixture);
    const seen: string[] = [];
    const external: HouseholdKernelParticipant = { id: "a-external", version: "1", economicInputs: {},
      prepare: (_context, period) => { seen.push(period.start); return { id: "a-external", operations: [] }; } };
    const participants = dispatch === "external" ? [first!, forged, external] : [first!, forged];
    let releaseBoundary: number | undefined;
    try {
      // The restored callback can reach the publisher with the forged date.
      // Publisher rejection must still be visible to the attempt meter.
      const forgedPeriod = direction === "earlier" ? original.period : utcMonthlyPeriods(due.period.end, 1)[0]!;
      expect(() => forged.prepare(fixture.runContext, forgedPeriod,
        { state: fixture.opening, primitiveState: fixture.kernel.executable.reconciledPrimitiveState }))
        .toThrow("PREMIUM_ORIGINAL_UNAVAILABLE");
      expect(attempts.splice(0)).toEqual([{ sourceId, eventAt }]);

      const result = runHouseholdKernel({ ...fixture, resultTier: "detail", overlay: { participants } }, {
        ...observer, sink: { record: measurement => {
          releaseBoundary ??= attempts.length;
          observer.sink.record(measurement);
        } },
      });
      expect(result.status).toBe("incomplete");
      expect(result.stoppedAt).toBe(due.period.start);
      expect(result.reachedThrough).toBe(original.period.end);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({
        code: "AFTERTAX_PREMIUM_NOT_ADMITTED", message: "PREMIUM_ORIGINAL_NOT_QUALIFIED",
      }));
      expect(canonicalSerialize(result.periods)).toBe(canonicalSerialize(prefix.periods));
      expect(canonicalSerialize(result.state)).toBe(canonicalSerialize(prefix.state));
      expect(canonicalSerialize(result.primitiveState)).toBe(canonicalSerialize(prefix.primitiveState));
      expect(result.state.accounts[ids.bank]!.cash.equals(money("10399.63"))).toBe(true);
      expect(result.periods.flatMap(period => period.transactions).map(tx => canonicalSerialize(tx)).sort())
        .toEqual([wage.transaction, original.recognition, original.settlement].map(tx => canonicalSerialize(tx)).sort());
      expect(Object.keys(result.state.d2PostedTransactions!).sort()).toEqual([wage.transaction.id, original.settlement.id].sort());
      expect(counters[`participant.${forged.id}.observations`]).toBeUndefined();
      if (dispatch === "grouped") {
        expect(counters.premiumGuardPreparations).toBe(1);
        expect(counters.premiumGuardObservations).toBe(1);
      } else {
        expect(counters.premiumGuardPreparations).toBeUndefined();
        expect(counters[`participant.${first!.id}.observations`]).toBe(counters["participant.cash_flow.operations"]);
        expect(seen).toEqual([...prefix.periods.map(period => period.period.start), due.period.start]);
      }
      const committedRead = { sourceId: original.witness.original.sourceId, eventAt: original.context.eventAt };
      expect(releaseBoundary).toBeDefined();
      expect(attempts.slice(0, releaseBoundary)).toContainEqual(committedRead);
      expect(attempts.slice(releaseBoundary)).toContainEqual(committedRead);
      expect(attempts.filter(attempt => attempt.sourceId === sourceId)).toEqual([]);

      if (dispatch === "grouped") {
        attempts.length = 0;
        const summary = runHouseholdKernel({ ...fixture, overlay: { participants } });
        expect(summary.runMetadata).toEqual(result.runMetadata);
        const restored = restorePortableHouseholdReplayArtifact(createPortableHouseholdReplayArtifact(summary));
        const replayed = replayHouseholdForecastWindow(restored, original.period);
        expect(replayed.status).toBe("completed");
        expect(canonicalSerialize(replayed.state)).toBe(canonicalSerialize(prefix.state));
        expect(attempts).toContainEqual(committedRead);
        expect(attempts.filter(attempt => attempt.sourceId === sourceId)).toEqual([]);
      }
    } finally {
      delete faults.onPremiumRead;
    }
  });

  it("matches the frozen reference for its supported elected wage path", () => {
    const fixture = recurringFixture(2);
    const { executionKernel: _kernel, participants: _participants, cashFlowInput, ...base } = fixture.kernel.executable;
    const reference = runReferenceWages({ runContext: fixture.runContext, compiled: {
      ...base, cashFlowInput: { ...cashFlowInput!, expenses: [] },
    } });
    const detail = runHouseholdKernel({ ...fixture, resultTier: "detail" });
    expect(reference.status, JSON.stringify(reference.diagnostics)).toBe("completed");
    expect(reference.state.accounts[ids.bank]!.cash.equals(money("11400"))).toBe(true);
    expect(canonicalSerialize(reference.state.positions)).toBe(canonicalSerialize(detail.state.positions));
    for (const { wage } of fixture.pairs) {
      expect(canonicalSerialize(reference.state.d2PostedTransactions?.[wage.transaction.id]))
        .toBe(canonicalSerialize(detail.state.d2PostedTransactions?.[wage.transaction.id]));
    }
  });

  it.each([1, 12, 24])("replays %i signed payroll and premium occurrences in a fresh process", count => {
    const fixture = recurringFixture(count);
    const detail = runHouseholdKernel({ ...fixture, resultTier: "detail" }), summary = runHouseholdKernel(fixture);
    expect(summary.runMetadata).toEqual(detail.runMetadata);
    expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(detail.state));
    const indices = [...new Set([detail.periods.findIndex(period => period.transactions.length > 0),
      ...(count >= 12 ? [12] : []), detail.periods.length - 1])];
    const selected = indices.map(index => detail.periods[index]!.period);
    const artifact = createPortableHouseholdReplayArtifact(summary, true);
    const warm = restorePortableHouseholdReplayArtifact(artifact);
    const expected = selected.map((window, i) => {
      const replayed = replayHouseholdForecastWindow(warm, window);
      expect(canonicalSerialize(replayed.periods)).toBe(canonicalSerialize([detail.periods[indices[i]!]!]));
      const pairs = fixture.pairs.filter(pair => pair.premium.original.context.eventAt < window.end);
      expect(replayed.state.accounts[ids.bank]!.cash.equals(money("10000").plus(money("399.63").times(decimal(String(pairs.length)))))).toBe(true);
      expect(Object.keys(replayed.state.d2PostedTransactions ?? {}).sort()).toEqual(
        pairs.flatMap(pair => [pair.wage.transaction.id, pair.premium.original.settlement.id]).sort());
      return { state: canonicalSerialize(replayed.state), periods: canonicalSerialize(replayed.periods) };
    });
    expect(expected.at(-1)!.state).toBe(canonicalSerialize(detail.state));
    const dir = mkdtempSync(join(tmpdir(), "pfm-c1-")), path = join(dir, "payload.json");
    try {
      writeFileSync(path, JSON.stringify({ artifact, selected, count }));
      const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("./recurringWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 20_000,
        env: { ...process.env, PFM_C1_PAYLOAD: path } });
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual(expected);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});
