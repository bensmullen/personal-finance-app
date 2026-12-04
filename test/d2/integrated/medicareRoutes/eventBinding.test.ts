import { describe, expect, it } from "vitest";
import { ValidationError } from "../../../../src/diagnostics/index.js";
import { domainId } from "../../../../src/identity/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { composeMedicareObligations, type MedicareObligation } from "../../../../src/simulation/d2/health/medicare/coordination/index.js";
import { medicareBankIrmaaExpenseDigest, registerMedicareBankIrmaaExpensePublisher,
  type MedicareBankPremiumFacts } from "../../../../src/simulation/d2/integration/medicareBank/index.js";
import { irmaaPinKey } from "../../../../src/simulation/d2/integration/medicareBank/originalSources.js";
import { medicareRouteObligationEvidenceDigest, qualifyMedicareRouteEventPlan as qualify,
  type BankRouteEventCandidate, type MedicareRouteEventPlanInput } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { bank, fixture, household, parts, payable, person, source, uuid } from "../medicareBank/scenario.js";
import { legalPorts, observation, publishers } from "./scenario.js";

type Authored = ReturnType<ReturnType<typeof publishers>["author"]>;
const runId = uuid(5);
const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const claim = (part: string, n = 0) => JSON.stringify(["medicare", household, person(n), part, "2026-06-01"]);
const refuse = (read: () => unknown) => expect(read).toThrow(ValidationError);
const sourceKeys = ["route", "a1", ...legalPorts] as const;
let publishersRegistered = 0;

function candidates(f: Authored): MedicareRouteEventPlanInput {
  const { request, ssaPins, irmaaPins } = f.doc.document;
  const { obligations } = composeMedicareObligations(request);
  const clocks = { runId, asOf: f.ref.query.asOf, dataCutoff: f.ref.query.dataCutoff, householdId: household };
  const publisherId = `event-binding-address-${++publishersRegistered}`;
  registerMedicareBankIrmaaExpensePublisher({ publisherId, readOriginal: () => {
    throw new Error("Event binding must never read paid expense originals");
  } });
  const ssa: MedicareRouteEventPlanInput["ssa"] = f.payments.map(award => {
    const n = Number(award.recipientPersonId.slice(-12)) - 10;
    return { award, ssaPin: ssaPins.find(pin => pin.recipientPersonId === award.recipientPersonId)!,
      deductions: obligations.filter(o => o.intendedRoute.kind === "ssa_benefit_deduction_pending" &&
        o.intendedRoute.benefitId === award.quotedAward.awardId && o.memberObligation.isPositive()),
      context: { ...clocks, eventId: `ssa-medicare:${award.claimId}`, eventAt: at(award.effectiveAt),
        personId: person(n), direction: "credit", bankAccountId: bank(n) } };
  });
  const bankCandidates = obligations.flatMap((obligation, i): BankRouteEventCandidate[] => {
    const { intendedRoute, part, period, effectiveAt, payerId, personId, recipientId, quoteId, coverageId } = obligation;
    if (intendedRoute.kind !== "aftertax_bank" || !obligation.memberObligation.isPositive()) return [];
    const n = Number(personId.slice(-12)) - 10, year = Number(effectiveAt.slice(0, 4));
    const bankAccountId = domainId("account", intendedRoute.sourceAccountId);
    const expenseId = domainId("expense", uuid(1000 + i * 4));
    const facts: MedicareBankPremiumFacts = { obligation, expenseId, settlementPriority: i,
      primitiveIds: { indexGrowth: domainId("primitive-instance", uuid(1001 + i * 4)),
        inflationLink: domainId("primitive-instance", uuid(1002 + i * 4)),
        recurrence: domainId("primitive-instance", uuid(1003 + i * 4)) },
      bank: { accountId: bankAccountId, householdId: household, payerId, classification: "BANK",
        evidence: source("bank_ownership", year) },
      payable: { liabilityId: payable(part, n), householdId: household, payerId, coverageId, personId, part, recipientId,
        quoteId, period, evidence: source(`payable:${part}`, year) } };
    const pin = irmaaPins.find(p => irmaaPinKey(p.query) === irmaaPinKey(obligation));
    const address = { version: "household-economic-original/v1" as const, family: "medicare" as const,
      publisherId: pin ? publisherId : "independent-general-expense", sourceId: `source:${expenseId}`, revisionId: "v1" };
    const peers = irmaaPins.filter(p => p !== pin && p.query.personId === personId);
    const digest = pin ? medicareBankIrmaaExpenseDigest(address, pin, facts, peers) : `sha256:${"a".repeat(64)}`;
    const eventAt = at(effectiveAt);
    return [{ confirmation: { ...facts, householdExpenseSource: { version: "household-expense-source/v1",
      beneficiary: person(n), bank: { publisherId: "bank-originals", sourceId: `bank:${bankAccountId}` },
      original: { ...address, digest } } },
    context: { ...clocks, direction: "debit", personId: domainId("person", payerId), bankAccountId, eventAt,
      eventId: `settlement:obligation:recognition:expense:${expenseId}:${eventAt}` } }];
  });
  return { reference: f.ref, runId, request, ssa, bank: bankCandidates };
}

function bindExpenseAddress(f: Authored, candidate: BankRouteEventCandidate,
  editPins?: (pin: Authored["doc"]["document"]["irmaaPins"][number],
    peers: Authored["doc"]["document"]["irmaaPins"]) => Authored["doc"]["document"]["irmaaPins"]): BankRouteEventCandidate {
  const { householdExpenseSource, ...facts } = candidate.confirmation;
  const address = householdExpenseSource!.original;
  const pins = f.doc.document.irmaaPins;
  const pin = pins.find(p => irmaaPinKey(p.query) === irmaaPinKey(facts.obligation))!;
  const peers = pins.filter(p => p !== pin && p.query.personId === pin.query.personId);
  const [selected, ...others] = editPins?.(pin, peers) ?? [pin, ...peers];
  const digest = medicareBankIrmaaExpenseDigest(address, selected!, facts, others);
  return { ...candidate, confirmation: { ...facts, householdExpenseSource: { ...householdExpenseSource!,
    original: { ...address, digest } } } };
}

describe("Medicare household-month event binding", () => {
  it("binds both physical event selections without changing authoritative state", () => {
    const p = publishers();
    const f = p.author();
    const input = candidates(f);
    const { state } = fixture();
    const before = canonicalSerialize(state);
    const { plan, verify } = qualify(input);
    const ssa = input.ssa[0]!, bankEvent = input.bank[0]!;
    expect(plan).toMatchObject({ version: "medicare-route-event-plan/v1", original: f.ref, runId, householdTotal: money("200"),
      evidenceTier: "conditional", committed: false, postable: false, netCashCoverage: "incomplete", taxEffectsCoverage: "incomplete" });
    expect(plan.ssa).toMatchObject([{ paymentClaimId: ssa.award.claimId, awardId: ssa.award.quotedAward.awardId,
      entitlementId: ssa.award.quotedAward.entitlementId, workerRecordPersonId: person(), recipientPersonId: person(),
      eventId: ssa.context.eventId, eventAt: at("2026-06-15"), bankAccountId: bank(), grossAmount: money("1500"),
      conditionalDeduction: money("80"), conditionalNet: money("1420"), ssaOriginalDigest: ssa.ssaPin.digest,
      deductions: [{ claimId: claim("part_b"), evidenceDigest: medicareRouteObligationEvidenceDigest(ssa.deductions[0]!) }] }]);
    expect(plan.bank).toMatchObject([{ claimId: claim("part_d"), eventId: bankEvent.context.eventId, eventAt: at("2026-06-03"),
      physicalClaimId: bankEvent.context.eventId.slice("settlement:".length), expenseId: bankEvent.confirmation.expenseId,
      primitiveIds: bankEvent.confirmation.primitiveIds, personId: person(), payerId: person(), bankAccountId: bank(),
      payableLiabilityId: payable("part_d"), settlementPriority: bankEvent.confirmation.settlementPriority, amount: money("120"),
      householdExpenseSource: bankEvent.confirmation.householdExpenseSource,
      evidenceDigest: medicareRouteObligationEvidenceDigest(bankEvent.confirmation.obligation) }]);
    expect(plan.zero).toEqual([]);
    expect(plan.excluded).toHaveLength(4);
    expect(plan.excluded.every(row => !Object.hasOwn(row, "claimId"))).toBe(true);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.ssa[0]!.deductions[0])).toBe(true);
    expect(Object.isFrozen(plan.bank[0]!.householdExpenseSource.original)).toBe(true);
    expect(canonicalSerialize(plan)).not.toMatch(/\b(journal|recognitionTransaction|settlementTransaction|paidExpenseBinding|d2PostedTransactions)\b/);
    verify();
    expect(canonicalSerialize(state)).toBe(before);
    expect(state.accounts[bank()]!.cash.equals(money("2000"))).toBe(true);
  });

  it("binds inverse routes for two beneficiaries and another household payer with stable ordering", () => {
    const f = publishers().author("2026-06", [{ ssaParts: ["part_d"], bankPayer: 1 }, { grant: true }]);
    const input = candidates(f);
    const { plan } = qualify(input);
    expect(plan.ssa.flatMap(e => e.deductions.map(d => d.claimId)).sort()).toEqual([claim("part_d"), claim("part_b", 1)].sort());
    expect(plan.bank).toEqual(expect.arrayContaining([expect.objectContaining({ claimId: claim("part_b"),
      personId: person(), payerId: person(1), bankAccountId: bank(1), amount: money("80") })]));
    const { request } = input;
    const reversed = { ...input, ssa: [...input.ssa].reverse(), bank: [...input.bank].reverse(),
      request: { ...request, awards: [...request.awards].reverse(), inventories: [...request.inventories].reverse(),
        deductionTerms: [...request.deductionTerms].reverse(),
        premiums: { ...request.premiums, coverages: [...request.premiums.coverages].reverse() } } };
    expect(qualify(reversed).plan).toEqual(plan);
    refuse(() => qualify({ ...input, bank: [input.bank[0]!, bindExpenseAddress(f, {
      ...input.bank[1]!, confirmation: { ...input.bank[1]!.confirmation, settlementPriority: input.bank[0]!.confirmation.settlementPriority },
    })] }));
  });

  it("retains empty, BANK-only, zero, no-deduction and net-zero branches", () => {
    for (const award of [true, false]) {
      const f = publishers().author("2026-06", [{ elected: [], award }]);
      const input = candidates(f), { plan } = qualify(input);
      expect(plan.excluded).toHaveLength(parts.length);
      expect(plan.zero).toEqual([]);
      expect(plan.bank).toEqual([]);
      expect(plan.ssa).toHaveLength(award ? 1 : 0);
      if (award) {
        expect(plan.ssa[0]!.conditionalNet.equals(money("1500"))).toBe(true);
        refuse(() => qualify({ ...input, ssa: [] }));
      }
    }
    const onlyBank = publishers().author("2026-06", [{ ssaParts: [] }]);
    const { plan: gross } = qualify(candidates(onlyBank));
    expect(gross.bank).toHaveLength(2);
    expect(gross.ssa[0]!.conditionalNet.equals(money("1500"))).toBe(true);

    const f = publishers().author("2026-06", [{ base: { part_b: "0", part_d: "0" }, surcharge: { b: "0", d: "0" } }]);
    const input = candidates(f), { plan } = qualify(input);
    expect(plan.bank).toHaveLength(0);
    expect(plan.ssa[0]!.deductions).toHaveLength(0);
    expect(plan.zero).toMatchObject([{ claimId: claim("part_b"), route: { kind: "SSA" } },
      { claimId: claim("part_d"), route: { kind: "BANK" } }]);
    expect(plan.zero.every(row => !Object.hasOwn(row, "physicalClaimId"))).toBe(true);
    const zeroRow = composeMedicareObligations(input.request).obligations[0]!;
    refuse(() => qualify({ ...input, ssa: [{ ...input.ssa[0]!, deductions: [zeroRow] }] }));
    const mixed = candidates(publishers().author());
    refuse(() => qualify({ ...input, bank: mixed.bank }));
    const onlyZeroBank = publishers().author("2026-06", [{ elected: ["part_a"], award: false, base: { part_a: "0" } }]);
    expect(qualify(candidates(onlyZeroBank)).plan).toMatchObject({ ssa: [], bank: [],
      zero: [{ claimId: claim("part_a"), route: { kind: "BANK" } }] });
    const exhausted = publishers().author("2026-06", [{ gross: "80" }]);
    expect(qualify(candidates(exhausted)).plan.ssa[0]!.conditionalNet.isZero()).toBe(true);
  });

  it("refuses same-account same-instant contention even with zero SSA net", () => {
    const f = publishers().author("2026-06", [{ elected: ["part_b", "part_a"], base: { part_b: "60", part_a: "10" }, gross: "80" }]);
    const { request } = f.doc.document;
    const updated = { ...f.doc.document, request: { ...request, premiums: { ...request.premiums,
      coverages: request.premiums.coverages.map(c => c.medicare!.premiumFor === "part_a" ?
        { ...c, quote: { ...c.quote, schedule: { ...c.quote.schedule, anchor: civilDate("2026-06-15") } } } : c) } } };
    const ref = f.republish(updated);
    const input = candidates({ ...f, ref, doc: { ...f.doc, document: updated } });
    const { plan } = qualify({ ...input, ssa: input.ssa.map(e =>
      ({ ...e, context: { ...e.context, bankAccountId: bank(1) } })) });
    expect(plan.ssa[0]!.conditionalNet.isZero()).toBe(true);
    expect(plan.bank[0]).toMatchObject({ claimId: claim("part_a"), eventAt: plan.ssa[0]!.eventAt });
    refuse(() => qualify(input));
  });

  it("requires the full canonical Part selection and full raw household-month request", () => {
    const input = candidates(publishers().author());
    const s = input.ssa[0]!, b = input.bank[0]!, d = s.deductions[0]!;
    qualify(input);
    const refuseSsa = (deductions: readonly MedicareObligation[]) => refuse(() => qualify({ ...input, ssa: [{ ...s, deductions }] }));
    for (const rows of [[], [d, d], [b.confirmation.obligation], [{ ...d, claimId: "renamed" }],
      [{ ...d, recipientId: "same-dollar-provider" }], [{ ...d, quoteId: "same-dollar-quote" }]]) refuseSsa(rows);
    for (const bankCandidates of [[], [b, b], [{ ...b, confirmation: { ...b.confirmation, obligation: d } }],
      [{ ...b, confirmation: { ...b.confirmation, obligation: { ...b.confirmation.obligation, claimId: claim("part_a") } } }]]) {
      refuse(() => qualify({ ...input, bank: bankCandidates }));
    }
    refuse(() => qualify({ ...input, ssa: [] }));
    refuse(() => qualify({ ...input, ssa: [s, s] }));
    const { request } = input;
    for (const changed of [{ ...request, inventories: [] }, { ...request, banks: [] },
      { ...request, deductionTerms: request.deductionTerms.map(t => ({ ...t, source: { ...t.source, version: "same-dollar" } })) },
      { ...request, deductionTerms: request.deductionTerms.map(t => ({ ...t, permittedAmount: t.permittedAmount.toJSON() })) },
      { ...request, awards: request.awards.map(a => ({ ...a, quote: { ...a.quote!, source: { ...a.quote!.source, version: "same-dollar" } } })) },
      { ...request, premiums: { ...request.premiums, unexpected: true } }]) {
      refuse(() => qualify({ ...input, request: changed as typeof request }));
    }
    const accessed = { ...s.award };
    let reads = 0;
    Object.defineProperty(accessed, "claimId", { get() { reads++; return s.award.claimId; } });
    refuse(() => qualify({ ...input, ssa: [{ ...s, award: accessed }] }));
    expect(reads).toBe(0);
  });

  it("refuses altered SSA payment, original pin and event context", () => {
    const input = candidates(publishers().author());
    const s = input.ssa[0]!;
    qualify(input);
    const { quotedAward } = s.award;
    const quote = quotedAward.quote!;
    for (const award of [{ ...s.award, recipientPersonId: person(1) }, { ...s.award, traceRefs: [] },
      { ...s.award, quotedAward: { ...quotedAward, quote: { ...quote, source: { ...quote.source, version: "new-quote" } } } },
      ...[{ awardId: "different-award" }, { workerRecordPersonId: person(1) }, { entitlementId: "different-entitlement" }].map(
        edit => ({ ...s.award, quotedAward: { ...s.award.quotedAward, ...edit } }))]) {
      refuse(() => qualify({ ...input, ssa: [{ ...s, award }] }));
    }
    refuse(() => qualify({ ...input, ssa: [{ ...s, ssaPin: { ...s.ssaPin, originalId: "different-original" } }] }));
    for (const edit of [{ personId: person(1) }, { eventId: "unknown" }, { eventAt: instant("2026-06-15T01:00:00.000Z") },
      { asOf: observation.asOf }, { dataCutoff: observation.dataCutoff }, { runId: "different-run" }, { direction: "debit" as const }]) {
      refuse(() => qualify({ ...input, ssa: [{ ...s, context: { ...s.context, ...edit } }] }));
    }
  });

  it("checks BANK scope, canonical physical identities and the exact dedicated expense address", () => {
    const f = publishers().author();
    const input = candidates(f), b = input.bank[0]!, c = b.confirmation;
    const admit = (candidate: BankRouteEventCandidate) => qualify({ ...input, bank: [candidate] }).plan;
    const original = admit(b);
    for (const edit of [{ bankAccountId: bank(1) }, { personId: person(1) }, { eventAt: at("2026-06-04") },
      { eventId: "wrong-settlement" }, { dataCutoff: observation.dataCutoff }]) {
      refuse(() => admit({ ...b, context: { ...b.context, ...edit } }));
    }
    for (const confirmation of [
      { ...c, bank: { ...c.bank, accountId: bank(1) } },
      { ...c, payable: { ...c.payable, personId: person(1) } },
      { ...c, payable: { ...c.payable, recipientId: "wrong-provider" } },
      { ...c, payable: { ...c.payable, quoteId: "wrong-quote" } },
      { ...c, bank: { ...c.bank, evidence: { ...c.bank.evidence, asOf: civilDate("2026-06-04") } } },
      { ...c, settlementPriority: Number.MAX_SAFE_INTEGER + 1 },
      { ...c, primitiveIds: { ...c.primitiveIds, recurrence: c.primitiveIds.indexGrowth } },
    ]) refuse(() => admit(bindExpenseAddress(f, { ...b, confirmation })));
    const expenseSource = c.householdExpenseSource!;
    refuse(() => admit(bindExpenseAddress(f, { ...b, confirmation: { ...c, householdExpenseSource: {
      ...expenseSource, original: { ...expenseSource.original, publisherId: "unregistered" } } } })));
    refuse(() => admit(bindExpenseAddress(f, b, pin => [pin])));
    refuse(() => admit(bindExpenseAddress(f, b, (pin, peers) =>
      [pin, ...peers.map(peer => ({ ...peer, candidateDigest: pin.candidateDigest }))])));
    const expenseId = domainId("expense", uuid(9999));
    const candidate = { confirmation: { ...c, expenseId }, context: { ...b.context,
      eventId: `settlement:obligation:recognition:expense:${expenseId}:${b.context.eventAt}` } };
    refuse(() => admit(candidate));
    const rebound = admit(bindExpenseAddress(f, { ...candidate, confirmation: { ...candidate.confirmation,
      householdExpenseSource: { ...expenseSource, original: { ...expenseSource.original, sourceId: "new-original" } } } }));
    expect(rebound.bank[0]!.claimId).toBe(original.bank[0]!.claimId);
    expect(rebound.bank[0]!.physicalClaimId).not.toBe(original.bank[0]!.physicalClaimId);
    expect(rebound.digest).not.toBe(original.digest);
    expect(rebound.postable).toBe(false);
  });

  it("refuses duplicate VS2 expense and settlement identities across distinct positive Part claims", () => {
    const f = publishers().author("2026-06", [{ ssaParts: [] }]);
    const input = candidates(f), [b, d] = input.bank;
    qualify(input);
    const duplicate = bindExpenseAddress(f, { confirmation: { ...d!.confirmation, expenseId: b!.confirmation.expenseId },
      context: { ...d!.context, eventId: b!.context.eventId } });
    refuse(() => qualify({ ...input, bank: [b!, duplicate] }));
  });

  it("requires a zero SSA peer in the dedicated BANK expense address", () => {
    const f = publishers().author("2026-06", [{ base: { part_b: "0", part_d: "90" }, surcharge: { b: "0", d: "30" } }]);
    const input = candidates(f);
    expect(qualify(input).plan.zero).toMatchObject([{ claimId: claim("part_b"), route: { kind: "SSA" } }]);
    refuse(() => qualify({ ...input, bank: [bindExpenseAddress(f, input.bank[0]!, pin => [pin])] }));
  });

  it("reconstructs from a serialized reference and reobserves history at the actual later cutoff", () => {
    const p = publishers(), f = p.author(), input = candidates(f);
    const bound = qualify(input);
    const serializedReference = JSON.parse(JSON.stringify(input.reference)) as typeof input.reference;
    const later = qualify({ ...input, reference: serializedReference }, observation);
    expect(later.plan).toEqual(bound.plan);
    for (const reference of [{ ...input.reference, publisherId: "wrong-publisher" },
      { ...input.reference, historyDigest: `sha256:${"0".repeat(64)}` }]) refuse(() => qualify({ ...input, reference }));
    const knownAt = at("2026-06-20");
    for (const status of ["active", "withdrawn"] as const) {
      f.history([f.doc, { ...f.doc, status, publishedAt: knownAt, knownAt, revisionId: "later" }]);
      bound.verify();
      refuse(later.verify);
      refuse(() => qualify(input, observation));
    }
  });

  it("checks A1 and legal amendments and rereads route, A1 and legal evidence before admission", () => {
    const p = publishers(), f = p.author(), input = candidates(f);
    qualify(input, observation);
    p.controls.a1 = history => history.query.dataCutoff === observation.dataCutoff.slice(0, 10) ? {
      ...history, revisions: [{ originalId: history.originals[0]!.originalId, revisionId: "new",
        kind: "amended", knownAt: civilDate("2026-06-20"), publishedAt: civilDate("2026-06-20") }],
    } : history;
    refuse(() => qualify(input, observation));
    delete p.controls.a1;
    const knownAt = at("2026-06-20");
    const historicalLegal = [...p.legalBook];
    p.controls.beforeLegal = (kind, query) => {
      if (kind === "returns" && query.knownAt === observation.dataCutoff) {
        const key = p.legalKey(query), docs = p.legalBook.get(key)!;
        const prior = docs.returns[0]!;
        p.legalBook.set(key, { ...docs, returns: [...docs.returns, { ...prior, knownAt, claimId: "updated-return" }] });
      }
    };
    refuse(() => qualify(input, observation));
    delete p.controls.beforeLegal;
    for (const [key, docs] of historicalLegal) p.legalBook.set(key, docs);
    p.resetMeter();
    p.controls.a1 = (history, count) => count < 3 ? history : { ...history, originals: [] };
    refuse(() => qualify(input));
    delete p.controls.a1;
    p.resetMeter();
    p.controls.route = (inventory, count) => count === 1 ? inventory : undefined;
    refuse(() => qualify(input));
    delete p.controls.route;
    p.resetMeter();
    p.controls.beforeLegal = (kind, query, count) => {
      if (kind === "returns" && count === 5) p.legalBook.delete(p.legalKey(query));
    };
    refuse(() => qualify(input));
  });

  it("bounds the reads and serialized bytes of 1/12/24 independent source months", () => {
    const run = (months: number) => {
      const totals = { output: 0, reads: { route: 0, a1: 0, rules: 0, enrollments: 0, returns: 0, determinations: 0, lifeEvents: 0 },
        bytes: { route: 0, a1: 0, rules: 0, enrollments: 0, returns: 0, determinations: 0, lifeEvents: 0 } };
      for (let n = 0; n < months; n++) {
        const p = publishers();
        const month = `${2026 + Math.floor(n / 12)}-${String(n % 12 + 1).padStart(2, "0")}`;
        const input = candidates(p.author(month, [{ grant: false }, { grant: true }]));
        p.resetMeter();
        const output = JSON.stringify(qualify(input).plan);
        expect(output).not.toMatch(/cms_irmaa|taxReturnRef|withholding|verifiedAward|candidateDigest|ssaPins|originalRef/);
        expect(output.match(/"historyDigest"/g)).toHaveLength(1);
        totals.output += Buffer.byteLength(output);
        for (const key of sourceKeys) {
          totals.reads[key] += p.meter[key].reads;
          totals.bytes[key] += p.meter[key].bytes;
        }
      }
      return totals;
    };
    const one = run(1), twelve = run(12), twentyFour = run(24);
    expect(one.reads).toEqual({ route: 2, a1: 6, rules: 12, enrollments: 12, returns: 6, determinations: 12, lifeEvents: 6 });
    for (const key of sourceKeys) {
      expect(twelve.reads[key]).toBe(12 * one.reads[key]);
      expect(twentyFour.reads[key]).toBe(24 * one.reads[key]);
      expect(twentyFour.bytes[key]).toBeLessThanOrEqual(2.1 * twelve.bytes[key]);
    }
    expect(twentyFour.output).toBeLessThanOrEqual(2.1 * twelve.output);
  });
});
