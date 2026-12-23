import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { bindSeriesEESources, bindSeriesEEForSettlement, eeOriginalIdentity, eeRequestDigest, type EEBinding, type EEOriginal } from "../../../../../src/simulation/d2/fixedIncome/seriesEE/sourceBinding/index.js";
import type { EERequest, EESource } from "../../../../../src/simulation/d2/fixedIncome/seriesEE/index.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { civilDate, instant } from "../../../../../src/time/index.js";
import { decimal, money, RoundingPolicy, USD } from "../../../../../src/values/index.js";
import { registerFixedIncomeEEPublisher, registerFixedIncomeTipsPublishers, type FixedIncomeSelection } from "../../../../../src/simulation/d2/fixedIncome/settlementQualification.js";
import { applyFixedIncomeEventAtomically } from "../../../../../src/state/index.js";
import { bankPublisher, openingState, physicalEEOwner, runFor, scheduledExecution, scheduledRuns, workerOwner, workerRun, workerMonthly } from "../../physicalFixture.js";
import { compileHouseholdKernelForRun, restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { recognizeFixedIncomeTaxEconomics, taxBalanceIds } from "../../../../../src/simulation/tax/participant.js";
import { householdEvidenceProof } from "../../../../../src/application/mortgageChartData.js";
import { forecastTransportCounters } from "../../../../../src/application/performance.js";
import { addPersonalObject, type JsonObject, type PersonalDraft } from "../../../../../src/application/personalMvp.js";
import { calculationFingerprint } from "../../../../../src/application/interactiveForecast.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import { registerRestoredReplayAdmission, runCompiledHouseholdProjection, runHouseholdForecastSummary, type HouseholdKernelParticipant } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import type { ReplayRestoreMeasurement } from "../../../../../src/simulation/r3/replayArtifact.js";
import { createRunContext, runId } from "../../../../../src/simulation/run.js";
import { domainId } from "../../../../../src/identity/index.js";
import { fixture as tipsFixture, pin as pinTips, publishers as tipsPublishers } from "../../tips/originalBinding/fixtures.js";
import { installPensionPublishers, pensionForecastRequest } from "../../../integrated/a1Benefits/pensionScenario.js";
import { bank, household, person, uuid } from "../../../integrated/medicareBank/scenario.js";

// Independently authored illustrative evidence; none of these are Treasury terms.
const month = (n: number) => civilDate(`2020-${String(n + 1).padStart(2, "0")}-01`);
const publication = "SYNTHETIC_ORIGINAL_DOCUMENT_ONLY:" + "issuer appendix ".repeat(80);
const source = (id: string, jurisdiction = "US"): EESource => ({ sourceId: id, ruleSnapshotId: `${id}:law`,
  ruleFamily: "series_ee", sourcePublication: publication, authority: "externally_verified", version: "illustration-1",
  publishedAt: month(0), asOf: month(0), jurisdiction, start: month(0), endExclusive: civilDate("2022-01-01"), projectionStatus: "verified" });
const original = (id = "000", owner = { householdId: "house", personId: "original-owner", wrapperId: "wrapper",
  holdingId: `holding:${id}`, bankAccountId: "wrapper-cash" }): EEOriginal => {
  const s = source(`evidence:${id}`);
  const request: EERequest = {
    lot: { householdId: owner.householdId, personId: owner.personId, beneficiaryId: "beneficiary", holdingId: owner.holdingId,
      bondId: `bond:${id}`, lotId: `lot:${id}`, basisId: `basis:${id}`, wrapperId: owner.wrapperId, taxBucket: "taxable",
      stateJurisdiction: "US:STATE", localJurisdiction: "US:STATE:CITY", fundingAccountId: "purchase-bank",
      destination: { accountId: owner.bankAccountId, personId: owner.personId, wrapperId: owner.wrapperId, kind: "wrapper_cash" },
      issueMonth: month(0), purchaseDate: month(0), acquisitionDate: month(0), face: money("200"), purchaseCost: money("100"),
      acquisitionCost: money("100"), treatment: "ordinary_original_owner", source: s,
      opening: { at: month(0), carrying: money("100"), purchaseBasis: money("100"), recognizedFederalInterest: money("0"),
        election: "redemption", redeemed: false, source: s } },
    period: { start: month(0), endExclusive: month(4) }, effectiveAt: month(3), knownAt: month(3), action: "redemption",
    rule: { issueMonth: month(0), source: s, method: "fixed_issue_schedule", posting: "monthly_interest_rounded_then_capitalized",
      interestRounding: new RoundingPolicy(2, "half_up"), capitalizationMonths: 1, stopAccruingAt: month(11),
      firstRedeemableAt: month(1), penalty: { endExclusive: month(1), forfeitureMonths: 1, treatment: "last_monthly_interest_only" },
      guarantee: null, schedule: Array.from({ length: 11 }, (_, i) => ({ start: month(i), endExclusive: month(i + 1),
        periodRate: decimal("0.01"), capitalize: true, source: s })) },
    taxRules: ["US", "US:STATE", "US:STATE:CITY"].map(jurisdiction => ({ source: source(`tax:${id}:${jurisdiction}`, jurisdiction),
      issueMonth: month(0), election: "redemption", treatment: jurisdiction === "US" ? "federal_interest_less_previously_recognized" : "state_local_exempt" })),
    redemptionQuote: { quoteId: `quote:${id}`, at: month(3), amount: money("103.03"), source: { ...s, asOf: month(3) } },
  };
  return { sourceId: `publisher:${id}`, version: "original-1", status: "active", request };
};
const pin = (o: EEOriginal, occurrenceId = o.sourceId): EEBinding => ({ occurrenceId, sourceId: o.sourceId,
  sourceVersion: o.version, digest: eeRequestDigest(o.request), identity: eeOriginalIdentity(o.request.lot),
  action: o.request.action, effectiveAt: o.request.effectiveAt, knownAt: o.request.knownAt, period: o.request.period });
const bind = (o: EEOriginal) => bindSeriesEESources([pin(o)], () => o);
const changed = (o: EEOriginal, request: EERequest): EEOriginal => ({ ...o, request });

const physicalOriginal = original("physical", physicalEEOwner);
const accrualOriginal = original("physical-accrual", physicalEEOwner);
const physicalAccrual = changed(accrualOriginal, { ...accrualOriginal.request, action: "valuation", effectiveAt: month(1) });
const badQuote = original("physical-bad-quote", physicalEEOwner);
const physicalBadQuote = changed(badQuote, { ...badQuote.request,
  redemptionQuote: { ...badQuote.request.redemptionQuote!, amount: money("103.04") } });
const priorOriginal = original("physical-prior-recognition", physicalEEOwner);
const physicalPrior = changed(priorOriginal, { ...priorOriginal.request, period: { ...priorOriginal.request.period, start: month(1) },
  lot: { ...priorOriginal.request.lot, opening: { ...priorOriginal.request.lot.opening, at: month(1), carrying: money("101"),
    recognizedFederalInterest: money("1"), source: { ...priorOriginal.request.lot.opening.source, asOf: month(1) } } } });
const penaltyOriginal = original("physical-forfeiture", physicalEEOwner);
const physicalPenalty = changed(penaltyOriginal, { ...penaltyOriginal.request, rule: { ...penaltyOriginal.request.rule!,
  penalty: { ...penaltyOriginal.request.rule!.penalty, endExclusive: month(6) } },
  redemptionQuote: { ...penaltyOriginal.request.redemptionQuote!, amount: money("102.01") } });
const workerOriginal = original("worker-redemption", workerOwner);
const eeBank = bankPublisher("ee-physical-bank", physicalEEOwner.householdId, physicalEEOwner.personId);
const workerBank = bankPublisher("ee-worker-bank", workerOwner.householdId, workerOwner.personId, workerOwner.bankAccountId);
const eePublisher = "physical-ee-issuer";
let workerIssuerWithdrawn = false;
registerFixedIncomeEEPublisher(eePublisher, id => {
  if (workerIssuerWithdrawn && id === workerOriginal.sourceId) return undefined;
  return [physicalOriginal, physicalAccrual, physicalBadQuote, physicalPrior, physicalPenalty, workerOriginal].find(item => item.sourceId === id);
});

function physical(o: EEOriginal, opening = "100", previouslyRecognized = "0") {
  const { lot, period, effectiveAt, knownAt } = o.request;
  const { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } = lot;
  const state = openingState(personId, holdingId, opening, { family: "series_ee", householdId,
    instrumentId: bondId, lotId, basisId, at: period.start, basis: money("100"), previouslyRecognizedFederalInterest: money(previouslyRecognized), election: "redemption" });
  const selection: FixedIncomeSelection = { family: "series_ee", publisherId: eePublisher, bank: eeBank.address,
    binding: { ...pin(o), identity: { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } } };
  return { state, selection, run: runFor(period.start, knownAt, period.endExclusive), holdingId, effectiveAt };
}

describe("canonical Series EE physical posting", () => {
  it("retires $100 basis and holding for $103.03 proceeds and $3.03 interest once", () => {
    const { state, selection, run, holdingId } = physical(physicalOriginal);
    const result = applyFixedIncomeEventAtomically(state, selection, run);
    if (result.status !== "committed") throw new Error(result.code);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0]!.legs.find(leg => leg.type === "income")!.amount.equals(money("3.03"))).toBe(true);
    expect(result.event.effects[0]!.taxCharacter.find(fact => fact.jurisdiction === "US")!.taxable.equals(money("3.03"))).toBe(true);
    expect(recognizeFixedIncomeTaxEconomics(result.event).taxEconomics.map(row => row.income.taxableInterest.amount.toString())).toEqual(["3.03"]);
    expect(state.accounts[physicalEEOwner.bankAccountId]!.cash.equals(money("128.03"))).toBe(true);
    expect(state.positions[holdingId]!.fixedIncome!.basis!.isZero()).toBe(true);
    expect(state.positions[holdingId]!.carryingValue.isZero()).toBe(true);
    expect(state.positions[holdingId]!.quantity.amount.isZero()).toBe(true);
    expect(Object.values(state.obligations)[0]!.originalAmount.equals(money("103.03"))).toBe(true);
    const before = canonicalSerialize(state);
    expect(() => applyFixedIncomeEventAtomically(state, selection, run)).toThrow();
    expect(canonicalSerialize(state)).toBe(before);
  });
  it("accrues $1 without a BANK deposit or currently taxable redemption-election interest", () => {
    const { state, selection, run, holdingId } = physical(physicalAccrual);
    const { bank: _bank, ...noncash } = selection;
    const result = applyFixedIncomeEventAtomically(state, noncash, run);
    if (result.status !== "committed") throw new Error(result.code);
    expect(result.transactions[0]!.legs.some(leg => leg.type === "cash")).toBe(false);
    expect(result.event.effects[0]!.taxCharacter.find(fact => fact.jurisdiction === "US")!.taxable.isZero()).toBe(true);
    expect(state.accounts[physicalEEOwner.bankAccountId]!.cash.equals(money("25"))).toBe(true);
    expect(state.positions[holdingId]!.carryingValue.equals(money("101"))).toBe(true);
    expect(state.positions[holdingId]!.fixedIncome!.basis!.equals(money("100"))).toBe(true);
  });
  it("recognizes only the $2.03 remainder of interest after $1 of prior recognized history", () => {
    const { state, selection, run, holdingId } = physical(physicalPrior, "101", "1");
    const posted = applyFixedIncomeEventAtomically(state, selection, run);
    if (posted.status !== "committed") throw new Error(posted.code);
    expect(state.accounts[physicalEEOwner.bankAccountId]!.cash.equals(money("128.03"))).toBe(true);
    expect(state.positions[holdingId]!.fixedIncome!.basis!.isZero()).toBe(true);
    expect(posted.event.effects[0]!.taxCharacter.find(fact => fact.jurisdiction === "US")!.taxable.equals(money("2.03"))).toBe(true);
    expect(recognizeFixedIncomeTaxEconomics(posted.event).taxEconomics.map(row => row.income.taxableInterest.amount.toString())).toEqual(["2.03"]);
    expect(posted.transactions[0]!.legs.find(leg => leg.type === "income")!.amount.equals(money("2.03"))).toBe(true);
  });
  it("physically settles $102.01 after the original issuer's early forfeiture", () => {
    const { state, selection, run } = physical(physicalPenalty);
    const posted = applyFixedIncomeEventAtomically(state, selection, run);
    if (posted.status !== "committed") throw new Error(posted.code);
    expect(state.accounts[physicalEEOwner.bankAccountId]!.cash.equals(money("127.01"))).toBe(true);
    expect(posted.event.effects[0]!.taxCharacter.find(fact => fact.jurisdiction === "US")!.taxable.equals(money("2.01"))).toBe(true);
  });
  it("settles the same original redemption in detail, summary and independent reference execution", () => {
    const { state, selection, run } = physical(physicalOriginal);
    const { optimized, independent, summary } = scheduledRuns(state, selection, run, "2020-05-01", 4);
    expect(optimized.periods.at(-1)!.netWorth.equals(money("128.03"))).toBe(true);
    expect(summary.periods.at(-1)!.netWorth.equals(money("128.03"))).toBe(true);
    expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(optimized.state));
    for (const result of [optimized, independent, summary]) {
      expect(result.outputCapabilities?.netWorth?.status).toBe("incomplete");
      expect(result.outputCapabilities?.netWorth?.diagnostics.some(row => row.category === "fixed_income_residence_mismatch")).toBe(true);
    }
  });
  it.each(["absent", "wrong", "wrong-household", "lookalike"] as const)("refuses a %s canonical tax owner before household redemption", taxOwner => {
    const { state, selection, run } = physical(physicalOriginal);
    const before = canonicalSerialize(state);
    const executions = scheduledExecution(state, selection, run, "2020-05-01", 4, taxOwner);
    for (const execute of Object.values(executions)) expect(execute).toThrow("Selected fixed-income originals require the canonical tax participant");
    expect(canonicalSerialize(state)).toBe(before);
  });
  it("accrues federal tax on only the independently characterized redemption interest", () => {
    const { state, selection, run } = physical(physicalOriginal);
    const executions = scheduledExecution(state, selection, run, "2020-05-01", 4, "qualified");
    for (const execute of Object.values(executions)) {
      const result = execute();
      expect(result.state.liabilities[taxBalanceIds("US:FEDERAL", "2020").liabilityId]!.balance).toEqual(money("0.30"));
      expect(result.state.accounts[physicalEEOwner.bankAccountId]!.cash).toEqual(money("128.03"));
      expect(result.periods.at(-1)!.netWorth).toEqual(money("127.73"));
    }
  });
  it("rejects a candidate whose BANK original is withdrawn by an external posting observer", () => {
    const { state, selection, run } = physical(physicalOriginal);
    const before = canonicalSerialize(state);
    let observedRedemption = false;
    const callback: HouseholdKernelParticipant = {
      id: "external-ee-observer", version: "1", economicInputs: {},
      prepare: () => ({ id: "external-ee-observer", operations: [] }),
      observe: (descriptor, facts, runtime) => {
        if (descriptor.operationClass === "fixed_income:occurrence" && facts.taxEconomics?.length) {
          observedRedemption = true;
          eeBank.withdraw();
        }
        return runtime;
      },
    };
    const executions = scheduledExecution(state, selection, run, "2020-05-01", 4, "canonical", [callback]);
    for (const execute of [executions.optimized, executions.summary]) {
      observedRedemption = false;
      try {
        expect(execute).toThrow("FIXED_INCOME_COMMITTED_SOURCE_CHANGED");
        expect(observedRedemption).toBe(true);
        expect(canonicalSerialize(state)).toBe(before);
      } finally { eeBank.restore(); }
    }
  });
  it("uses the ordinary production compiler and baseline worker with independently addressed EE", () => {
    const { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } = workerOriginal.request.lot;
    const selection: FixedIncomeSelection = { family: "series_ee", publisherId: eePublisher, bank: workerBank.address,
      binding: { ...pin(workerOriginal), identity: { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } } };
    const run = workerRun(selection, "100", "100", purchaseDate, "2020-01-01", "2020-05-01", "2020-04-01");
    const { response, model } = run;
    expect(response).toMatchObject({ outcome: "result", result: { requiresFixedIncomeSourceObservation: true } });
    if (response.outcome !== "result" || !("points" in response.result)) throw new Error("EE worker forecast unavailable");
    expect(response.result.points.at(-1)).toMatchObject({ cash: { amount: "128.03", currency: "USD" },
      investmentValue: { amount: "0", currency: "USD" } });
    expect(response.result.points.at(-1)!.outputCapabilities?.netWorth?.status).toBe("incomplete");
    const replay = response.result.points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.replayArtifact as { basis: unknown };
    const restored = restoreHouseholdForecastEvidence(structuredClone(replay.basis), model);
    expect(restored.periods.at(-1)!.cash.equals(money("128.03"))).toBe(true);
    expect(workerMonthly(run)).toMatchObject({ outcome: "result", sourceIdentityMatched: true,
      detail: { cashChange: "103.03", otherReceipts: "103.03", receipts: [expect.objectContaining({ label: "Series EE redemption proceeds", amount: "103.03" })] } });
    try {
      expect(workerMonthly(run, workerBank.withdraw)).toMatchObject({ outcome: "error" });
      expect(() => restoreHouseholdForecastEvidence(structuredClone(replay.basis), model)).toThrow();
    } finally { workerBank.restore(); }
  });
  it("rejects a cent quote discrepancy, mismatched canonical basis and withdrawn BANK", () => {
    const mismatched = physical(physicalBadQuote);
    expect(applyFixedIncomeEventAtomically(mismatched.state, mismatched.selection, mismatched.run).status).toBe("incomplete");
    expect(mismatched.state.accounts[physicalEEOwner.bankAccountId]!.cash.equals(money("25"))).toBe(true);
    const { state, selection, run, holdingId } = physical(physicalOriginal);
    const pos = state.positions[holdingId]!;
    state.positions[holdingId] = { ...pos, fixedIncome: { ...pos.fixedIncome!, basis: money("100.01") } };
    const before = canonicalSerialize(state);
    expect(() => applyFixedIncomeEventAtomically(state, selection, run)).toThrow("FIXED_INCOME_LOT_OR_BASIS_MISMATCH");
    expect(canonicalSerialize(state)).toBe(before);
    state.positions[holdingId] = pos;
    const restored = canonicalSerialize(state);
    eeBank.withdrawAfterNextRead();
    try {
      expect(() => applyFixedIncomeEventAtomically(state, selection, run)).toThrow("FIXED_INCOME_SOURCE_CHANGED_BEFORE_COMMIT");
      expect(canonicalSerialize(state)).toBe(restored);
    } finally { eeBank.restore(); }
  });
  it.each(["lotId", "basisId"] as const)("rejects a second holding with the same canonical %s", field => {
    const { state, selection, run, holdingId } = physical(physicalOriginal);
    const position = state.positions[holdingId]!;
    const duplicateId = domainId("position", "91000000-0000-4000-8000-000000000018");
    state.positions[duplicateId] = { ...position, id: duplicateId, fixedIncome: { ...position.fixedIncome!,
      lotId: field === "lotId" ? position.fixedIncome!.lotId : "different-lot",
      basisId: field === "basisId" ? position.fixedIncome!.basisId : "different-basis" } };
    const before = canonicalSerialize(state);
    expect(() => applyFixedIncomeEventAtomically(state, selection, run)).toThrow("FIXED_INCOME_DUPLICATE_LOT_OR_BASIS");
    expect(canonicalSerialize(state)).toBe(before);
  });
  it("rejects a previously incomplete redemption replay when the independent BANK admission changes", () => {
    const { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } = workerOriginal.request.lot;
    const selection: FixedIncomeSelection = { family: "series_ee", publisherId: eePublisher, bank: workerBank.address,
      binding: { ...pin(workerOriginal), identity: { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } } };
    workerBank.withdraw();
    try {
      const run = workerRun(selection, "100", "100", purchaseDate, "2020-01-01", "2020-05-01", "2020-04-01");
      expect(run.response).toMatchObject({ outcome: "result", result: { status: "incomplete" } });
      if (run.response.outcome !== "result" || !("points" in run.response.result)) throw new Error("Missing incomplete EE result");
      expect(run.response.result.points.at(-1)).toMatchObject({ cash: { amount: "25" }, investmentValue: { amount: "100" } });
      workerBank.restore();
      expect(workerMonthly(run)).toMatchObject({ outcome: "error" });
    } finally { workerBank.restore(); }
  });
  it("reobserves the EE issuer after the final selected-evidence callback and on warm and cold archive restore", () => {
    const { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } = workerOriginal.request.lot;
    const selection: FixedIncomeSelection = { family: "series_ee", publisherId: eePublisher, bank: workerBank.address,
      binding: { ...pin(workerOriginal), identity: { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } } };
    const run = workerRun(selection, "100", "100", purchaseDate, "2020-01-01", "2020-05-01", "2020-04-01");
    if (run.response.outcome !== "result" || !("points" in run.response.result)) throw new Error("EE worker forecast unavailable");
    const proof = structuredClone(householdEvidenceProof(run.response.result.points));
    const restored = restoreHouseholdForecastEvidence(proof, run.model);
    expect(restored.periods.at(-1)!.cash).toEqual(money("128.03"));
    expect(() => registerRestoredReplayAdmission(restored.replay, () => {})).toThrow("fixed-income history was not independently admitted");
    expect(() => registerRestoredReplayAdmission(restored.replay, () => {}, {
      state: restored.replay.kernel.executable.reconciledOpeningState,
    })).toThrow("fixed-income history was not independently admitted");
    try {
      expect(workerMonthly(run, () => { workerIssuerWithdrawn = true; })).toMatchObject({ outcome: "error" });
      expect(workerIssuerWithdrawn).toBe(true);
      expect(() => restoreHouseholdForecastEvidence(proof, run.model)).toThrow();
      expect(() => restoreHouseholdForecastEvidence(structuredClone(proof), run.model)).toThrow();
    } finally { workerIssuerWithdrawn = false; }
  });
});

describe("Series EE retained original history through the ordinary worker", () => {
  // Three independent worker forecasts (up to 24 issuer checkpoints each),
  // followed by real cold regeneration and warm publisher re-observation.
  // Allow a bounded integration budget while keeping every growth assertion.
  it("measures 1, 12 and 24 successive issuer checkpoints, including cold and warm replay", () => {
    const checkpoint = (n: number) => civilDate(`${2020 + Math.floor(n / 12)}-${String(n % 12 + 1).padStart(2, "0")}-01`);
    // Independently authored monthly cent-rounded values for the synthetic 1% issue.
    const balances = ["100", "101", "102.01", "103.03", "104.06", "105.10", "106.15", "107.21", "108.28", "109.36",
      "110.45", "111.55", "112.67", "113.80", "114.94", "116.09", "117.25", "118.42", "119.60", "120.80", "122.01", "123.23", "124.46", "125.70", "126.96"];
    const bytes = (value: unknown) => new TextEncoder().encode(canonicalSerialize(value)).length;
    const samples = [1, 12, 24].map(count => {
      const seed = original(`growth-${count}`, workerOwner);
      const law = (value: EESource): EESource => ({ ...value, endExclusive: checkpoint(36) });
      const originals = Array.from({ length: count }, (_, index): EEOriginal => {
        const start = checkpoint(index), effectiveAt = checkpoint(index + 1), r = seed.request;
        const { redemptionQuote: _quote, ...valuation } = r;
        return { ...seed, sourceId: `growth-${count}:${index}`, request: { ...valuation, action: "valuation",
          effectiveAt, knownAt: effectiveAt, period: { start, endExclusive: checkpoint(index + 2) },
          lot: { ...r.lot, source: law(r.lot.source), opening: { ...r.lot.opening, at: start,
            carrying: money(balances[index]!), source: { ...law(r.lot.opening.source), asOf: start } } },
          rule: { ...r.rule!, source: law(r.rule!.source), stopAccruingAt: checkpoint(25),
            schedule: Array.from({ length: 25 }, (_, i) => ({ start: checkpoint(i), endExclusive: checkpoint(i + 1),
              periodRate: decimal("0.01"), capitalize: true, source: law(r.rule!.source) })) },
          taxRules: r.taxRules.map(row => ({ ...row, source: law(row.source) })),
        } };
      });
      const byId = new Map(originals.map(item => [item.sourceId, item]));
      const sizes = new Map(originals.map(item => [item.sourceId, bytes(item)]));
      let reads = 0, consumedOriginalBytes = 0;
      const publisherId = `growth-ee-${count}`;
      registerFixedIncomeEEPublisher(publisherId, id => {
        reads++;
        consumedOriginalBytes += sizes.get(id) ?? 0;
        return byId.get(id);
      });
      const events: FixedIncomeSelection[] = originals.map(item => {
        const { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } = item.request.lot;
        return { family: "series_ee", publisherId, binding: { ...pin(item), identity: {
          householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate,
        } } };
      });
      const run = workerRun(events[0]!, "100", "100", checkpoint(0), checkpoint(0), checkpoint(count + 1), checkpoint(count), events);
      const { response, model } = run;
      if (response.outcome !== "result" || !("points" in response.result)) throw new Error("EE history worker forecast unavailable");
      const result = response.result;
      expect(result.points).toHaveLength(count + 1);
      expect(result.points.at(-1)!.investmentValue).toEqual({ amount: decimal(balances[count]!).toString(), currency: "USD" });
      expect(result.points.at(-1)!.cash).toEqual({ amount: "25", currency: "USD" });
      const artifact = householdEvidenceProof(result.points);
      if (!artifact) throw new Error("EE history replay evidence missing");
      expect(artifact.encoded).not.toContain(publication);
      const transported = structuredClone(artifact);
      const baselineReads = reads;
      const measurements: ReplayRestoreMeasurement[] = [];
      const observer = { now: () => 0, record: (measurement: ReplayRestoreMeasurement) => { measurements.push(measurement); } };
      const cold = restoreHouseholdForecastEvidence(transported, model, observer);
      expect(cold.periods.at(-1)!.investmentValue).toEqual(money(balances[count]!));
      const coldReads = reads - baselineReads;
      expect(restoreHouseholdForecastEvidence(transported, model, observer)).toBe(cold);
      const warmReads = reads - baselineReads - coldReads;
      expect(measurements.map(measurement => measurement.cache)).toEqual(["cold", "warm"]);
      const { checkpointRecordChanges, checkpointIndexNodesVisited } = measurements[0]!;
      expect(checkpointRecordChanges).toBeGreaterThan(0);
      expect(checkpointIndexNodesVisited).toBeDefined();
      expect(measurements[0]!.checkpointFullStateMaterializations ?? 0).toBe(0);
      const transport = forecastTransportCounters(result);
      expect(transport.sharedReplayProofCount).toBe(1);
      const sample = { reads, baselineReads, coldReads, warmReads, checkpointRecordChanges: checkpointRecordChanges!,
        checkpointIndexNodesVisited: checkpointIndexNodesVisited!,
        consumedOriginalBytes, distinctOriginalBytes: [...sizes.values()].reduce((sum, size) => sum + size, 0),
        archiveBytes: new TextEncoder().encode(artifact.encoded).length, transportBytes: transport.portableSectionsBytesAfter! };
      console.info("Synthetic EE source history", JSON.stringify({ count, ...sample }));
      expect(sample.reads).toBeGreaterThanOrEqual(count);
      expect(sample.consumedOriginalBytes).toBeGreaterThanOrEqual(sample.distinctOriginalBytes);
      return sample;
    });
    for (const metric of ["reads", "baselineReads", "coldReads", "warmReads", "checkpointRecordChanges", "checkpointIndexNodesVisited", "archiveBytes", "transportBytes"] as const) {
      expect(samples[2]![metric], metric).toBeLessThanOrEqual(samples[1]![metric] * 2.5);
    }
  }, 45_000);
});

describe("source-qualified combined Treasury and retirement BANK contention", () => {
  function jointScenario() {
    installPensionPublishers({ months: [1] });
    const base = pensionForecastRequest(1, true);
    const treasury = { householdId: household, personId: person(), bankAccountId: bank(), wrapperId: uuid(710), holdingId: uuid(711) };
    const eeOwner = { ...treasury, holdingId: uuid(712) };
    const tips = tipsFixture("joint-treasury", false, treasury, true);
    registerFixedIncomeTipsPublishers(tipsPublishers([tips]));
    const jointBank = bankPublisher("joint-treasury-bank", household, person(), bank(), "household");
    // These are two distinct independently owned lots and basis histories.
    // Reusing the TIPS tag would falsely address the same lot and basis twice.
    const authoredEE = original("joint-series-ee", eeOwner);
    const date = civilDate, issueMonth = date("2025-10-01"), openingAt = date("2026-01-01"), effectiveAt = date("2026-01-15");
    const legal = (value: EESource): EESource => ({ ...value, publishedAt: issueMonth, asOf: issueMonth,
      start: issueMonth, endExclusive: date("2028-01-01") });
    const r = authoredEE.request;
    const ee: EEOriginal = { ...authoredEE, request: { ...r, effectiveAt, knownAt: effectiveAt,
      period: { start: openingAt, endExclusive: date("2026-02-01") },
      lot: { ...r.lot, issueMonth, purchaseDate: issueMonth, acquisitionDate: issueMonth, source: legal(r.lot.source),
        opening: { ...r.lot.opening, at: openingAt, carrying: money("103.03"), source: { ...legal(r.lot.opening.source), asOf: openingAt } } },
      rule: { ...r.rule!, issueMonth, source: legal(r.rule!.source), firstRedeemableAt: date("2025-11-01"),
        stopAccruingAt: date("2026-02-01"), penalty: { ...r.rule!.penalty, endExclusive: date("2025-11-01") },
        schedule: ["2025-10-01", "2025-11-01", "2025-12-01", "2026-01-01"].map((start, i) => ({ start: date(start),
          endExclusive: date(["2025-11-01", "2025-12-01", "2026-01-01", "2026-02-01"][i]!), periodRate: decimal("0.01"), capitalize: true, source: legal(r.rule!.source) })) },
      taxRules: r.taxRules.map(row => ({ ...row, issueMonth, source: legal(row.source) })),
      redemptionQuote: { ...r.redemptionQuote!, at: effectiveAt, source: { ...legal(r.redemptionQuote!.source), asOf: effectiveAt } },
    } };
    registerFixedIncomeEEPublisher("joint-ee-original", id => id === ee.sourceId ? ee : undefined);
    const { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, purchaseDate } = ee.request.lot;
    const events: FixedIncomeSelection[] = [{ family: "tips", binding: pinTips(tips), bank: jointBank.address },
      { family: "series_ee", publisherId: "joint-ee-original", bank: jointBank.address, binding: { ...pin(ee),
        identity: { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } } }];
    let model: PersonalDraft = addPersonalObject(base.model, "Account", treasury.wrapperId, { name: "Treasury holdings", owner_id: person(),
      account_type: "taxable_brokerage", tax_treatment: "taxable", opening_date: openingAt, opening_balance: "0" });
    for (const [selection, value, basis, acquired] of [[events[0]!, "1000", "1000", "2025-07-15"], [events[1]!, "103.03", "100", issueMonth]] as const) {
      const identity = selection.binding.identity;
      model = addPersonalObject(model, "Investment", identity.holdingId, { account_id: treasury.wrapperId, owner_id: person(), investment_type: "bond",
        instrument_subtype: selection.family, quantity: "1", price: value, market_value: value, cost_basis: basis, acquisition_date: acquired,
        tax_lots: [{ id: identity.lotId, acquired, quantity: "1", basis }] });
    }
    // The editor's add operation leaves derived prices to the observed snapshot.
    model = { ...model, objects: { ...model.objects, Investment: model.objects.Investment!.map(item => {
      const row = item as JsonObject, price = row.investment_id === treasury.holdingId ? "1000" : "103.03";
      return { ...row, price, market_value: price };
    }) } };
    model = addPersonalObject(model, "Expense", uuid(713), { owner_id: household, category: "Synthetic same-day expense", amount: "6250",
      frequency: "monthly", start_date: effectiveAt, payment_account_id: bank() });
    const originalCompiler = base.request.compiler;
    const compiler = { ...originalCompiler, fixedIncomeSources: events,
      cashFlow: { ...originalCompiler.cashFlow!, asOf: openingAt }, investments: { ...originalCompiler.investments!, asOf: openingAt },
      liabilities: { ...originalCompiler.liabilities!, asOf: openingAt }, contentionPolicy: { id: "joint-treasury-funding", version: "1" as const,
        rules: [{ before: "fixed_income:occurrence", after: "cash_expense_settlement" }, { before: "pension:payment", after: "cash_expense_settlement" }] } };
    const expenseFirstCompiler = { ...compiler, contentionPolicy: { id: "joint-treasury-expense-first", version: "1" as const,
      rules: compiler.contentionPolicy.rules.map(({ before, after }) => ({ before: after, after: before })) } };
    const request = { ...base.request, compiler };
    const runContext = createRunContext({ runId: runId(request.runIdentity), scenarioId: domainId("scenario", uuid(6)),
      asOf: instant("2026-02-01T00:00:00.000Z"), dataCutoff: instant("2026-02-01T00:00:00.000Z"),
      simulationStart: instant("2026-01-01T00:00:00.000Z"), simulationEnd: instant("2026-02-01T00:00:00.000Z"), baseCurrency: USD });
    return { base, model, compiler, expenseFirstCompiler, request, runContext, treasury, eeOwner, jointBank, ee, tips };
  }
  let joint: ReturnType<typeof jointScenario>;
  beforeAll(() => { joint = jointScenario(); });

  // Each case runs the real source-qualified scheduler. The first four also
  // execute its independent reference and summary paths, including candidate
  // ordering comparisons. Keep a finite per-case allowance for that work.
  it("uses the same-instant coupon, redemption and pension to fund an ordinary expense with SSA in the same household", () => {
    const { model, compiler, runContext, treasury, eeOwner, ee, tips } = joint;
    const compiled = compileHouseholdKernelForRun(model, compiler, runContext);
    if (compiled.status !== "compiled") throw new Error(compiled.diagnostics.map(row => `${row.code}: ${row.message}`).join(", "));
    const tipsIdentity = tips.security.identity;
    expect(ee.request.lot.lotId).not.toBe(tipsIdentity.lotId);
    expect(ee.request.lot.basisId).not.toBe(tipsIdentity.basisId);
    expect(compiled.value.executable.reconciledOpeningState.accounts[bank()]!.cash).toEqual(money("5000"));
    expect(compiled.value.executable.reconciledOpeningState.accounts[bank(4)]!.cash).toEqual(money("0"));
    const expenseAt = instant("2026-01-15T00:00:00.000Z");
    const expenseClaimId = `obligation:recognition:expense:${uuid(713)}:${expenseAt}`;
    const input = { compiled: compiled.value.executable, runContext };
    const detail = runCompiledHouseholdProjection(input), independent = reference(input);
    const summary = runHouseholdForecastSummary({ kernel: compiled.value.kernel, overlay: compiled.value.executable, runContext });
    expect(detail.periods, canonicalSerialize(detail.diagnostics)).toHaveLength(1);
    expect(canonicalSerialize(detail.periods[0]!.transactions)).toBe(canonicalSerialize(independent.periods[0]!.transactions));
    expect(canonicalSerialize(detail.state)).toBe(canonicalSerialize(independent.state));
    expect(canonicalSerialize(detail.state)).toBe(canonicalSerialize(summary.state));
    expect(detail.state.accounts[bank()]!.cash).toEqual(money("47.99"));
    expect(detail.state.accounts[bank(4)]!.cash).toEqual(money("1200"));
    expect(detail.state.obligations[expenseClaimId]).toMatchObject({ originalAmount: money("6250"), outstandingAmount: money("0"),
      settlementIds: [`settlement:${expenseClaimId}`] });
    expect(detail.periods[0]!.cashFlow!.expenseCashSettlement).toEqual(money("6250"));
    expect(detail.periods[0]!.liquidityShortfalls).toEqual([]);
    const credits = detail.periods[0]!.transactions.flatMap(tx => tx.legs.filter(leg => leg.type === "cash" && leg.accountId === bank() && leg.posting === "debit")
      .map(leg => ({ at: tx.date, amount: leg.amount.amount.toString() })));
    expect(credits).toHaveLength(3);
    expect(credits.every(credit => credit.at === expenseAt)).toBe(true);
    expect(credits.map(credit => credit.amount).sort()).toEqual(["10.4", "103.03", "1184.56"].sort());
    expect(detail.state.positions[treasury.holdingId]!.carryingValue).toEqual(money("1040"));
    expect(detail.state.positions[treasury.holdingId]!.fixedIncome!.basis).toEqual(money("1040"));
    expect(detail.state.positions[eeOwner.holdingId]!.quantity.amount.isZero()).toBe(true);
    expect(detail.state.positions[eeOwner.holdingId]!.fixedIncome!.basis).toEqual(money("0"));
    // This fixture's issuer jurisdictions differ from the household's NY
    // residence. Its exact independent BANK and position evidence remains
    // valid, while after-tax net worth must retain the tax owner's diagnostic.
    for (const result of [detail, independent, summary]) {
      expect(result.outputCapabilities?.netWorth?.status).toBe("incomplete");
      expect(result.outputCapabilities?.netWorth?.diagnostics.some(row => row.category === "fixed_income_residence_mismatch")).toBe(true);
    }
  }, 30_000);

  it.each(["same-instant expense first", "expense one day before funding"] as const)("retains the unpaid expense and exact funding evidence for %s", order => {
    const { model, compiler, expenseFirstCompiler, runContext } = joint;
    const earlier = order === "expense one day before funding";
    const expenseAt = instant(earlier ? "2026-01-14T00:00:00.000Z" : "2026-01-15T00:00:00.000Z");
    const expenseClaimId = `obligation:recognition:expense:${uuid(713)}:${expenseAt}`;
    const expenseModel: PersonalDraft = earlier ? { ...model, objects: { ...model.objects,
      Expense: model.objects.Expense!.map(item => ({ ...(item as JsonObject), start_date: expenseAt.slice(0, 10) })) } } : model;
    const expenseFirst = compileHouseholdKernelForRun(expenseModel, earlier ? compiler : expenseFirstCompiler, runContext);
    if (expenseFirst.status !== "compiled") throw new Error("Combined expense-first compiler unavailable");
    const input = { compiled: expenseFirst.value.executable, runContext };
    const late = runCompiledHouseholdProjection(input), independent = reference(input);
    const summary = runHouseholdForecastSummary({ kernel: expenseFirst.value.kernel, overlay: input.compiled, runContext });
    for (const result of [late, independent, summary]) {
      expect(result.periods, canonicalSerialize(result.diagnostics)).toHaveLength(1);
      expect(result.state.accounts[bank()]!.cash).toEqual(money("6297.99"));
      expect(result.state.accounts[bank(4)]!.cash).toEqual(money("1200"));
      expect(result.state.obligations[expenseClaimId]).toMatchObject({ originalAmount: money("6250"), outstandingAmount: money("6250"), settlementIds: [] });
      expect(result.periods[0]!.liquidityShortfalls).toEqual([expect.objectContaining({ claimId: expenseClaimId,
        evaluatedAt: expenseAt, requestedAmount: money("6250"), fundedAmount: money("5000"), shortfallAmount: money("1250") })]);
      expect(result.periods[0]!.constraintOutcomes).toContainEqual(expect.objectContaining({ claimId: expenseClaimId,
        evaluatedAt: expenseAt, status: "unfunded", acceptedAmount: money("0") }));
    }
    for (const result of [late, independent]) {
      expect(result.periods[0]!.cashFlow!.expenseCashSettlement).toEqual(money("0"));
      expect(result.periods[0]!.transactions.filter(tx => tx.id === `tx:recognition:recognition:expense:${uuid(713)}:${expenseAt}`)).toHaveLength(1);
      expect(result.periods[0]!.transactions.some(tx => tx.id === `tx:settlement:${expenseClaimId}`)).toBe(false);
    }
    expect(summary.periods[0]!.expenseCashSettlement).toEqual(money("0"));
    expect(canonicalSerialize(late.periods[0]!.transactions)).toBe(canonicalSerialize(independent.periods[0]!.transactions));
    expect(canonicalSerialize(late.state)).toBe(canonicalSerialize(independent.state));
    expect(canonicalSerialize(late.state)).toBe(canonicalSerialize(summary.state));
  }, 30_000);

  it("rolls back the joint period when no policy resolves materially different funding outcomes", () => {
    const { model, compiler, runContext } = joint;
    const compiled = compileHouseholdKernelForRun(model, { ...compiler, contentionPolicy: { id: "joint-treasury-unordered", version: "1", rules: [] } }, runContext);
    if (compiled.status !== "compiled") throw new Error("Unordered joint Treasury compiler unavailable");
    const input = { compiled: compiled.value.executable, runContext };
    for (const result of [runCompiledHouseholdProjection(input), reference(input),
      runHouseholdForecastSummary({ kernel: compiled.value.kernel, overlay: input.compiled, runContext })]) {
      expect(result.status).toBe("incomplete");
      expect(result.diagnostics.some(row => row.code === "HOUSEHOLD_CONTENTION_UNRESOLVED")).toBe(true);
      expect(result.periods).toHaveLength(0);
      expect(canonicalSerialize(result.state)).toBe(canonicalSerialize(input.compiled.reconciledOpeningState));
    }
  }, 30_000);

  // Baseline, independently restored archive, selected journal replay and
  // publisher revocation are separate source-observed boundaries.
  it("publishes the joint worker forecast, restores its archive and rejects a revoked BANK original", () => {
    const { base, model, request, jointBank } = joint;
    const response = executeForecastWorkerRequest({ ...base, model, request, fingerprint: calculationFingerprint("baseline_forecast", model, request) }, { now: () => 0 });
    expect(response).toMatchObject({ outcome: "result", result: { requiresBenefitSourceObservation: true, requiresFixedIncomeSourceObservation: true } });
    if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Combined Treasury worker forecast unavailable");
    expect(response.result.points[0]).toMatchObject({ cash: { amount: "1247.99", currency: "USD" }, investmentValue: { amount: "1040", currency: "USD" } });
    expect(response.result.points[0]!.outputCapabilities?.netWorth?.status).toBe("incomplete");
    const proof = householdEvidenceProof(response.result.points);
    expect(restoreHouseholdForecastEvidence(structuredClone(proof), model).periods[0]!.cash).toEqual(money("1247.99"));
    const run = { response, model, request };
    expect(workerMonthly(run)).toMatchObject({ outcome: "result", sourceIdentityMatched: true,
      detail: { cashChange: "-3752.01", otherReceipts: "103.03" } });
    let projected = false;
    try {
      expect(workerMonthly(run, () => { projected = true; jointBank.withdraw(); })).toMatchObject({ outcome: "error" });
      expect(projected).toBe(true);
      expect(() => restoreHouseholdForecastEvidence(structuredClone(proof), model)).toThrow();
    }
    finally { jointBank.restore(); }
  }, 45_000);

  it("preserves the expense-first shortfall across the worker and cold archive boundary", () => {
    const { base, model, expenseFirstCompiler } = joint;
    const request = { ...base.request, compiler: expenseFirstCompiler };
    const response = executeForecastWorkerRequest({ ...base, model, request, fingerprint: calculationFingerprint("baseline_forecast", model, request) }, { now: () => 0 });
    if (response.outcome !== "result" || !("points" in response.result)) throw new Error("Expense-first Treasury worker forecast unavailable");
    const expenseAt = instant("2026-01-15T00:00:00.000Z");
    const claimId = `obligation:recognition:expense:${uuid(713)}:${expenseAt}`;
    const point = response.result.points[0]!;
    expect(point.cash).toEqual({ amount: "7497.99", currency: "USD" });
    expect(point.liquidityShortfalls).toEqual([expect.objectContaining({ claimId, evaluatedAt: expenseAt,
      requestedAmount: { amount: "6250", currency: "USD" }, fundedAmount: { amount: "5000", currency: "USD" },
      shortfallAmount: { amount: "1250", currency: "USD" } })]);
    const proof = householdEvidenceProof(response.result.points);
    const restored = restoreHouseholdForecastEvidence(structuredClone(proof), model);
    expect(restored.periods[0]!.liquidityShortfalls).toEqual([expect.objectContaining({ claimId, evaluatedAt: expenseAt,
      requestedAmount: money("6250"), fundedAmount: money("5000"), shortfallAmount: money("1250") })]);
    expect(restored.periods[0]!.expenseCashSettlement).toEqual(money("0"));
  }, 30_000);
});

describe("independent original Series EE source binder", () => {
  it("uses two fresh settlement reads and rejects a changed second response even when the publisher reuses its object", () => {
    const item = original("settlement-observation", physicalEEOwner);
    const { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } = item.request.lot;
    const binding = { ...pin(item), identity: { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate } };
    let reads = 0;
    const admitted = bindSeriesEEForSettlement(binding, () => { reads++; return item; });
    expect(reads).toBe(2);
    expect(admitted).toMatchObject({ result: { occurrences: [expect.objectContaining({ summary: expect.objectContaining({ cashDelta: money("103.03") }) })] } });

    reads = 0;
    const changedOriginal = { ...item, request: { ...item.request } };
    const denied = bindSeriesEEForSettlement(binding, () => {
      if (++reads === 2) Object.assign(changedOriginal.request, { redemptionQuote: { ...item.request.redemptionQuote!, amount: money("103.04") } });
      return changedOriginal;
    });
    expect(reads).toBe(2);
    expect(denied).toMatchObject({ result: { occurrences: [], diagnostics: [expect.objectContaining({ code: "ORIGINAL_CHANGED" })] } });
  });
  it("re-reads publisher and emits exact conditional original-cost redemption character", () => {
    const o = original(); const before = canonicalSerialize(o); let reads = 0;
    const result = bindSeriesEESources([pin(o)], id => { expect(id).toBe(o.sourceId); reads++; return o; });
    expect(reads).toBe(2); expect(result.diagnostics).toEqual([]);
    const c = result.occurrences[0]!;
    expect(c).toMatchObject({ committed: false, postable: false, funding: "incomplete", physicalRedemption: "incomplete", kind: "redemption" });
    expect(c.summary.cashDelta.equals(money("103.03"))).toBe(true);
    expect(c.summary.redeemedPrincipal.equals(money("100"))).toBe(true);
    expect(c.summary.basisDelta.equals(money("-100"))).toBe(true);
    expect(c.taxCharacter.find(t => t.jurisdiction === "US")!.taxable.equals(money("3.03"))).toBe(true);
    expect(c.coverage.find(x => x.affectedOutput === "settlement")!.coverage).toBe("incomplete");
    expect(Object.isFrozen(c.summary)).toBe(true); expect(canonicalSerialize(o)).toBe(before);
    expect(bind(o)).toEqual(result);
  });
  it("binds sourced monthly noncash accrual, separate forfeiture and guarantee illustrations", () => {
    const o = original(); const r = o.request;
    const accrue = bind(changed(o, { ...r, action: "valuation", effectiveAt: month(1) })).occurrences[0]!;
    expect(accrue.summary.assetDelta.equals(money("1"))).toBe(true); expect(accrue.summary.cashDelta.isZero()).toBe(true);
    const penalty = bind(changed(o, { ...r, rule: { ...r.rule!, penalty: { ...r.rule!.penalty, endExclusive: month(6) } },
      redemptionQuote: { ...r.redemptionQuote!, amount: money("102.01") } })).occurrences[0]!;
    expect(penalty.summary.values.forfeitedInterest.equals(money("1.02"))).toBe(true);
    expect(penalty.summary.cashDelta.equals(money("102.01"))).toBe(true);
    const guarantee = bind(changed(o, { ...r, rule: { ...r.rule!, guarantee: { at: month(3), purchaseMultiple: decimal("2"), eligible: true } },
      redemptionQuote: { ...r.redemptionQuote!, amount: money("200") } })).occurrences[0]!;
    expect(guarantee.summary.values.guaranteeUplift.equals(money("96.97"))).toBe(true);
    expect(guarantee.summary.cashDelta.equals(money("200"))).toBe(true);
  });
  it("does not tax previously recognized interest twice", () => {
    const o = original(); const r = o.request;
    const next = changed(o, { ...r, period: { ...r.period, start: month(1) }, lot: { ...r.lot,
      opening: { ...r.lot.opening, at: month(1), carrying: money("101"), recognizedFederalInterest: money("1"),
        source: { ...r.lot.opening.source, asOf: month(1) } } } });
    const c = bind(next).occurrences[0]!;
    expect(c.taxCharacter.find(t => t.jurisdiction === "US")!.taxable.equals(money("2.03"))).toBe(true);
    expect(c.summary.netWorthDelta.equals(money("2.03"))).toBe(true);
  });
  it("pins complete canonical input with fixed-size v1 SHA-256, including unused future rows", () => {
    const o = original(); const p = pin(o);
    expect(p.digest).toBe(`ee-request/v1:sha256:${createHash("sha256").update(canonicalSerialize(o.request)).digest("hex")}`);
    expect(p.digest).toMatch(/^ee-request\/v1:sha256:[a-f0-9]{64}$/);
    const updates: EEOriginal[] = [
      { ...o, version: "original-2" }, { ...o, sourceId: "other-publisher" },
      changed(o, { ...o.request, redemptionQuote: { ...o.request.redemptionQuote!, amount: money("103.04") } }),
      changed(o, { ...o.request, rule: { ...o.request.rule!, schedule: o.request.rule!.schedule.map((row, i) => i === 10 ? { ...row, periodRate: decimal("0.02") } : row) } }),
      changed(o, { ...o.request, taxRules: [] }),
    ];
    for (const updated of updates) {
      const result = bindSeriesEESources([p], () => updated);
      expect(result.occurrences).toEqual([]); expect(result.diagnostics[0]!.code).toBe("ORIGINAL_CHANGED");
    }
  });
  it("refuses absent, withdrawn, stale and mid-read changed publisher originals", () => {
    const o = original(); const p = pin(o);
    for (const fetched of [undefined, { ...o, status: "withdrawn" as const }]) {
      expect(bindSeriesEESources([p], () => fetched).diagnostics[0]!.code).toBe("ORIGINAL_UNAVAILABLE");
    }
    expect(bindSeriesEESources([p], () => { throw new Error("offline"); }).diagnostics[0]!.code).toBe("ORIGINAL_UNAVAILABLE");
    for (const updated of [undefined, { ...o, status: "withdrawn" as const }, { ...o, version: "new-version" },
      changed(o, { ...o.request, knownAt: month(4) })]) {
      let reads = 0;
      const result = bindSeriesEESources([p], () => ++reads === 1 ? o : updated);
      expect(reads).toBe(2); expect(result.occurrences).toEqual([]); expect(result.diagnostics).toHaveLength(1);
    }
    expect(bindSeriesEESources([{ ...p, digest: canonicalSerialize(o.request) }], () => o).diagnostics[0]!.code).toBe("INVALID_BINDING");
  });
  it("refuses consumer identity, cost, wrapper, beneficiary and event rewrites", () => {
    const o = original(); const p = pin(o);
    for (const identity of [{ ...p.identity, personId: "inheritor" }, { ...p.identity, lotId: "another-lot" },
      { ...p.identity, basisId: "another-basis" }, { ...p.identity, purchaseCost: money("100.01") },
      { ...p.identity, wrapperId: "other-wrapper" }, { ...p.identity, beneficiaryId: "other" },
      { ...p.identity, destination: { ...p.identity.destination, accountId: "bank" } }]) {
      expect(bindSeriesEESources([{ ...p, identity }], () => o).diagnostics[0]!.code).toBe("IDENTITY_MISMATCH");
    }
    expect(bindSeriesEESources([{ ...p, effectiveAt: month(4) }], () => o).diagnostics[0]!.code).toBe("EVENT_MISMATCH");
  });
  it("rejects incomplete vintage, quote delta, early redemption, future evidence and unsupported ownership", () => {
    const o = original(); const r = o.request;
    const requests: EERequest[] = [
      { ...r, redemptionQuote: { ...r.redemptionQuote!, amount: money("103.04") } },
      { ...r, rule: { ...r.rule!, firstRedeemableAt: month(4), penalty: { ...r.rule!.penalty, endExclusive: month(4) } } },
      { ...r, rule: { ...r.rule!, schedule: r.rule!.schedule.slice(1) } },
      { ...r, rule: { ...r.rule!, issueMonth: month(1) } },
      { ...r, rule: { ...r.rule!, source: { ...r.rule!.source, projectionStatus: "explicit_projected" } } },
      { ...r, rule: { ...r.rule!, source: { ...r.rule!.source, asOf: month(4) } }, knownAt: month(5) },
      { ...r, lot: { ...r.lot, treatment: "inherited" } }, { ...r, action: "education_redemption" },
      { ...r, lot: { ...r.lot, opening: { ...r.lot.opening, purchaseBasis: money("99") } } },
    ];
    for (const request of requests) {
      const result = bind(changed(o, request));
      expect(result.occurrences).toEqual([]); expect(result.diagnostics[0]!.code).toBe("EVALUATION_INCOMPLETE");
      expect(result.diagnostics[0]!.outputs!.some(x => x.coverage === "incomplete")).toBe(true);
    }
  });
  it("keeps valid economics separate from incomplete federal/state/local fiscal facts", () => {
    const o = original(); const r = o.request;
    for (const request of [{ ...r, taxRules: [] }, { ...r, lot: { ...r.lot, opening: { ...r.lot.opening, election: "unsupported" as const } } },
      { ...r, taxRules: r.taxRules.map(t => ({ ...t, source: { ...t.source, asOf: month(4) } })), knownAt: month(5) },
      { ...r, taxRules: r.taxRules.map(t => ({ ...t, source: { ...t.source, jurisdiction: "WRONG" } })) }]) {
      const c = bind(changed(o, request)).occurrences[0]!;
      expect(c.summary.cashDelta.equals(money("103.03"))).toBe(true); expect(c.taxCharacter).toEqual([]);
      for (const output of ["federal_tax", "state_tax", "local_tax"]) expect(c.coverage.find(x => x.affectedOutput === output)!.coverage).toBe("incomplete");
    }
    const federalOnly = bind(changed(o, { ...r, taxRules: r.taxRules.slice(0, 1) })).occurrences[0]!;
    expect(federalOnly.taxCharacter).toHaveLength(1);
    expect(federalOnly.coverage.find(x => x.affectedOutput === "federal_tax")!.coverage).toBe("complete");
    expect(federalOnly.coverage.find(x => x.affectedOutput === "state_tax")!.coverage).toBe("incomplete");
  });
  it("rejects all reused occurrences and lot-wide redemption claims without reserving global usage", () => {
    const a = original(); const p = pin(a);
    expect(bindSeriesEESources([p, p], () => a).diagnostics.every(d => d.code === "DUPLICATE_OCCURRENCE")).toBe(true);
    const b = { ...a, sourceId: "later-original", request: { ...a.request, effectiveAt: civilDate("2020-04-02"),
      knownAt: civilDate("2020-04-02"), redemptionQuote: { ...a.request.redemptionQuote!, at: civilDate("2020-04-02"),
        source: { ...a.request.redemptionQuote!.source, asOf: civilDate("2020-04-02") } } } };
    const lookup = (id: string) => id === a.sourceId ? a : b;
    const result = bindSeriesEESources([p, pin(b)], lookup);
    expect(result.occurrences).toEqual([]); expect(result.diagnostics.map(d => d.code)).toEqual(["DUPLICATE_CLAIM", "DUPLICATE_CLAIM"]);
    expect(bindSeriesEESources([pin(b), p], lookup)).toEqual(result);
    expect(bind(a).occurrences).toHaveLength(1); expect(bind(a).occurrences).toHaveLength(1);
  });
  it("has linear compact payload growth for 1/12/120 distinct originals, independent of source order", () => {
    const sizes = [1, 12, 120].map(count => {
      const originals = Array.from({ length: count }, (_, i) => original(String(i).padStart(3, "0")));
      const catalog = new Map(originals.map(o => [o.sourceId, o]));
      const bindings = originals.map(o => pin(o));
      const result = bindSeriesEESources(bindings, id => catalog.get(id));
      expect(result.occurrences).toHaveLength(count); expect(result.diagnostics).toEqual([]);
      expect(bindSeriesEESources([...bindings].reverse(), id => catalog.get(id))).toEqual(result);
      const payload = JSON.stringify(result);
      for (const literal of [publication, '"schedule"', '"periodRate"', '"taxRules"', '"sourcePublication"', '"lot"', '"request"']) expect(payload).not.toContain(literal);
      for (const c of result.occurrences) expect(c.digest).toHaveLength("ee-request/v1:sha256:".length + 64);
      expect(new Set(result.occurrences.map(c => c.digest)).size).toBe(count);
      return new TextEncoder().encode(payload).length;
    });
    // Constant wrapper overhead and fixed-width distinct identities; 3% allows
    // JSON separators and framing, not duplication of schedules or tax catalogs.
    expect(sizes[1]! / sizes[0]!).toBeGreaterThan(12 * 0.97); expect(sizes[1]! / sizes[0]!).toBeLessThan(12 * 1.03);
    expect(sizes[2]! / sizes[1]!).toBeGreaterThan(10 * 0.97); expect(sizes[2]! / sizes[1]!).toBeLessThan(10 * 1.03);
  });
});
