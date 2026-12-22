import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bindSeriesEESources, eeOriginalIdentity, eeRequestDigest, type EEBinding, type EEOriginal } from "../../../../../src/simulation/d2/fixedIncome/seriesEE/sourceBinding/index.js";
import type { EERequest, EESource } from "../../../../../src/simulation/d2/fixedIncome/seriesEE/index.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { civilDate } from "../../../../../src/time/index.js";
import { decimal, money, RoundingPolicy } from "../../../../../src/values/index.js";
import { registerFixedIncomeEEPublisher, type FixedIncomeSelection } from "../../../../../src/simulation/d2/fixedIncome/settlementQualification.js";
import { applyFixedIncomeEventAtomically } from "../../../../../src/state/index.js";
import { bankPublisher, openingState, runFor, scheduledRuns, workerOwner, workerRun, workerMonthly } from "../../physicalFixture.js";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { recognizeFixedIncomeTaxEconomics } from "../../../../../src/simulation/tax/participant.js";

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

const physicalOriginal = original("physical");
const accrualOriginal = original("physical-accrual");
const physicalAccrual = changed(accrualOriginal, { ...accrualOriginal.request, action: "valuation", effectiveAt: month(1) });
const badQuote = original("physical-bad-quote");
const physicalBadQuote = changed(badQuote, { ...badQuote.request,
  redemptionQuote: { ...badQuote.request.redemptionQuote!, amount: money("103.04") } });
const priorOriginal = original("physical-prior-recognition");
const physicalPrior = changed(priorOriginal, { ...priorOriginal.request, period: { ...priorOriginal.request.period, start: month(1) },
  lot: { ...priorOriginal.request.lot, opening: { ...priorOriginal.request.lot.opening, at: month(1), carrying: money("101"),
    recognizedFederalInterest: money("1"), source: { ...priorOriginal.request.lot.opening.source, asOf: month(1) } } } });
const penaltyOriginal = original("physical-forfeiture");
const physicalPenalty = changed(penaltyOriginal, { ...penaltyOriginal.request, rule: { ...penaltyOriginal.request.rule!,
  penalty: { ...penaltyOriginal.request.rule!.penalty, endExclusive: month(6) } },
  redemptionQuote: { ...penaltyOriginal.request.redemptionQuote!, amount: money("102.01") } });
const workerOriginal = original("worker-redemption", workerOwner);
const eeBank = bankPublisher("ee-physical-bank", "house", "original-owner");
const workerBank = bankPublisher("ee-worker-bank", workerOwner.householdId, workerOwner.personId, workerOwner.bankAccountId);
const eePublisher = "physical-ee-issuer";
registerFixedIncomeEEPublisher(eePublisher, id => [physicalOriginal, physicalAccrual, physicalBadQuote, physicalPrior, physicalPenalty, workerOriginal].find(item => item.sourceId === id));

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
    expect(state.accounts["wrapper-cash"]!.cash.equals(money("128.03"))).toBe(true);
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
    expect(state.accounts["wrapper-cash"]!.cash.equals(money("25"))).toBe(true);
    expect(state.positions[holdingId]!.carryingValue.equals(money("101"))).toBe(true);
    expect(state.positions[holdingId]!.fixedIncome!.basis!.equals(money("100"))).toBe(true);
  });
  it("recognizes only the $2.03 remainder of interest after $1 of prior recognized history", () => {
    const { state, selection, run, holdingId } = physical(physicalPrior, "101", "1");
    const posted = applyFixedIncomeEventAtomically(state, selection, run);
    if (posted.status !== "committed") throw new Error(posted.code);
    expect(state.accounts["wrapper-cash"]!.cash.equals(money("128.03"))).toBe(true);
    expect(state.positions[holdingId]!.fixedIncome!.basis!.isZero()).toBe(true);
    expect(posted.event.effects[0]!.taxCharacter.find(fact => fact.jurisdiction === "US")!.taxable.equals(money("2.03"))).toBe(true);
    expect(recognizeFixedIncomeTaxEconomics(posted.event).taxEconomics.map(row => row.income.taxableInterest.amount.toString())).toEqual(["2.03"]);
    expect(posted.transactions[0]!.legs.find(leg => leg.type === "income")!.amount.equals(money("2.03"))).toBe(true);
  });
  it("physically settles $102.01 after the original issuer's early forfeiture", () => {
    const { state, selection, run } = physical(physicalPenalty);
    const posted = applyFixedIncomeEventAtomically(state, selection, run);
    if (posted.status !== "committed") throw new Error(posted.code);
    expect(state.accounts["wrapper-cash"]!.cash.equals(money("127.01"))).toBe(true);
    expect(posted.event.effects[0]!.taxCharacter.find(fact => fact.jurisdiction === "US")!.taxable.equals(money("2.01"))).toBe(true);
  });
  it("settles the same original redemption in detail, summary and independent reference execution", () => {
    const { state, selection, run } = physical(physicalOriginal);
    const { optimized, independent, summary } = scheduledRuns(state, selection, run, "2020-05-01", 4);
    expect(optimized.periods.at(-1)!.netWorth.equals(money("128.03"))).toBe(true);
    expect(summary.periods.at(-1)!.netWorth.equals(money("128.03"))).toBe(true);
    expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(optimized.state));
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
    const replay = response.result.points[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)!.replayArtifact as { basis: unknown };
    const restored = restoreHouseholdForecastEvidence(structuredClone(replay.basis), model);
    expect(restored.periods.at(-1)!.cash.equals(money("128.03"))).toBe(true);
    expect(workerMonthly(run)).toMatchObject({ outcome: "result", sourceIdentityMatched: true,
      detail: { cashChange: "103.03", otherReceipts: "103.03", receipts: [expect.objectContaining({ label: "Series EE redemption proceeds", amount: "103.03" })] } });
    try {
      expect(workerMonthly(run, workerBank.withdraw)).toMatchObject({ outcome: "error" });
    } finally { workerBank.restore(); }
  });
  it("rejects a cent quote discrepancy, mismatched canonical basis and withdrawn BANK", () => {
    const mismatched = physical(physicalBadQuote);
    expect(applyFixedIncomeEventAtomically(mismatched.state, mismatched.selection, mismatched.run).status).toBe("incomplete");
    expect(mismatched.state.accounts["wrapper-cash"]!.cash.equals(money("25"))).toBe(true);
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
});

describe("independent original Series EE source binder", () => {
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
