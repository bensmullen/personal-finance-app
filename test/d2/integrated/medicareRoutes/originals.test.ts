import { describe, expect, it } from "vitest";
import { ValidationError } from "../../../../src/diagnostics/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { composeMedicareObligations } from "../../../../src/simulation/d2/health/medicare/coordination/index.js";
import { medicareRouteObligationEvidenceDigest, medicareRouteOriginalDigest, medicareRouteQuotedAwardDigest,
  qualifyMedicareRouteOriginal as qualify, registerMedicareRouteOriginalProvider,
  type MedicareRoutePartition,
  type MedicareRouteOriginalDocument, type MedicareRouteOriginalInventory,
  type MedicareRouteOriginalPublication, type MedicareRouteOriginalReference } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { bindSsaOriginals } from "../../../../src/simulation/d2/retirement/benefits/ssaOriginalBinding/index.js";
import { pin } from "../../retirement/benefits/ssaOriginalBinding/fixtures.js";
import { bank, fixture, household, person, source } from "../medicareBank/scenario.js";
import { cutoff, legalPorts, observation, publishers } from "./scenario.js";

const claim = (part: string, n = 0) => JSON.stringify(["medicare", household, person(n), part, "2026-06-01"]);
const july = { start: civilDate("2026-07-01"), endExclusive: civilDate("2026-08-01") };
const refuse = (read: () => unknown) => expect(read).toThrow(ValidationError);
const changedRequest = (edit: (request: MedicareRouteOriginalDocument["request"]) => MedicareRouteOriginalDocument["request"]) =>
  (doc: MedicareRouteOriginalDocument): MedicareRouteOriginalDocument => ({ ...doc, request: edit(doc.request) });

function expectInstallments(inventory: MedicareRoutePartition, { ref, doc, payments }:
  ReturnType<ReturnType<typeof publishers>["author"]>): void {
  expect(inventory.ssaInstallments).toEqual(payments.map(payment => ({
    recipientPersonId: payment.recipientPersonId, awardId: payment.quotedAward.awardId,
    entitlementId: payment.quotedAward.entitlementId, workerRecordPersonId: payment.quotedAward.workerRecordPersonId,
    paymentClaimId: payment.claimId, collectionAt: payment.effectiveAt, grossAmount: payment.grossAmount,
    ssaOriginalDigest: doc.document.ssaPins.find(pin => pin.recipientPersonId === payment.recipientPersonId)!.digest,
    quotedAwardDigest: medicareRouteQuotedAwardDigest(payment.quotedAward), originalRef: ref.digest,
  })));
}

describe("Medicare household-month route originals", () => {
  it("authenticates B via SSA and D via BANK with exact amounts and distinct dates", () => {
    const f = publishers().author();
    const { ref, payments } = f;
    const { state } = fixture();
    const before = canonicalSerialize(state);
    const { inventory, verify } = qualify(ref);
    expect(inventory).toMatchObject({ evidenceTier: "conditional", committed: false, postable: false,
      netCashCoverage: "incomplete", taxEffectsCoverage: "incomplete" });
    const [b, d] = inventory.obligations;
    expect(b).toMatchObject({ claimId: claim("part_b"), originalRef: ref.digest, personId: person(), payerId: person(),
      recipientId: "provider:part_b", quoteId: "quote:0:part_b:2026-06", coverageId: "coverage:0:part_b:2026-06",
      planId: "plan:0:part_b", effectiveAt: "2026-06-01", collectionAt: "2026-06-15", zero: false,
      route: { kind: "SSA", paymentClaimId: payments[0]!.claimId,
        entitlementId: payments[0]!.quotedAward.entitlementId, awardId: payments[0]!.quotedAward.awardId,
        workerRecordPersonId: person() } });
    expect(d).toMatchObject({ claimId: claim("part_d"), originalRef: ref.digest,
      effectiveAt: "2026-06-03", collectionAt: "2026-06-03", route: { kind: "BANK", accountId: bank() } });
    expect(b!.memberBase.equals(money("60"))).toBe(true);
    expect(b!.grossBase.equals(money("60"))).toBe(true);
    expect(b!.employerShare.equals(money("0"))).toBe(true);
    expect(b!.surcharge.equals(money("20"))).toBe(true);
    expect(b!.memberObligation.toJSON()).toEqual(money("80").toJSON());
    expect(d!.memberObligation.equals(money("120"))).toBe(true);
    expect(inventory.householdTotal.equals(money("200"))).toBe(true);
    expect(payments[0]!.grossAmount.equals(money("1500"))).toBe(true);
    expect(payments[0]!.grossAmount.minus(b!.memberObligation).equals(money("1420"))).toBe(true);
    expect(inventory.excluded).toHaveLength(4);
    expect(inventory.excluded.every(row => row.reason === "source-excluded" && !Object.hasOwn(row, "claimId"))).toBe(true);
    expect(Object.keys(inventory).sort()).toEqual(["committed", "evidenceTier", "excluded", "householdTotal",
      "netCashCoverage", "obligations", "original", "postable", "ssaInstallments", "taxEffectsCoverage"]);
    expect(Object.keys(ref).sort()).toEqual(["digest", "historyDigest", "publisherId", "query", "revisionId", "sourceId", "version"]);
    expect(Object.keys(b!).sort()).toEqual(["claimId", "collectionAt", "coverageId", "effectiveAt", "employerShare",
      "evidenceDigest", "grossBase", "memberBase", "memberObligation", "originalRef", "part", "payerId", "personId",
      "planId", "quoteId", "recipientId", "route", "surcharge", "zero"]);
    expectInstallments(inventory, f);
    expect(inventory.obligations.map(row => row.evidenceDigest)).toEqual(
      composeMedicareObligations(f.doc.document.request).obligations.map(medicareRouteObligationEvidenceDigest));
    verify();
    expect(canonicalSerialize(state)).toBe(before);
    expect(state.accounts[bank()]!.cash.equals(money("2000"))).toBe(true);
  });

  it("supports inverse routes, exact zero totals, another household payer and a compatible Part A", () => {
    const { ref } = publishers().author("2026-06", [
      { elected: ["part_b", "part_d", "part_a"], ssaParts: ["part_d"], surcharge: { b: "0", d: "0" },
        base: { part_b: "0", part_d: "120", part_a: "10" }, bankPayer: 1 },
      { elected: [], award: false },
    ]);
    const { inventory } = qualify(ref);
    expect(inventory.obligations.map(row => row.claimId)).toEqual([claim("part_a"), claim("part_b"), claim("part_d")]);
    expect(inventory.obligations[0]).toMatchObject({ route: { kind: "BANK", accountId: bank(1) }, payerId: person(1) });
    const [, b, d] = inventory.obligations;
    expect(b).toMatchObject({ zero: true, personId: person(), payerId: person(1),
      route: { kind: "BANK", accountId: bank(1) } });
    expect(b!.memberObligation.equals(money("0"))).toBe(true);
    expect(d!.surcharge.equals(money("0"))).toBe(true);
    expect(d!.memberObligation.equals(money("120"))).toBe(true);
    expect(d).toMatchObject({ zero: false, route: { kind: "SSA" }, collectionAt: "2026-06-15" });
    expect(inventory.excluded.filter(r => r.personId === person(1))).toHaveLength(6);
  });

  it("admits separate beneficiary claims for the same Part and month", () => {
    const f = publishers().author("2026-06", [{}, { ssaParts: ["part_d"], grant: true }]);
    const { ref } = f;
    const { inventory } = qualify(ref, observation);
    expect(inventory.obligations.map(row => row.claimId)).toEqual(
      [claim("part_b"), claim("part_d"), claim("part_b", 1), claim("part_d", 1)].sort());
    expect(inventory.householdTotal.equals(money("400"))).toBe(true);
    expectInstallments(inventory, f);
    const reversed = f.republish({ ...f.doc.document, ssaPins: [...f.doc.document.ssaPins].reverse(),
      request: { ...f.doc.document.request, awards: [...f.doc.document.request.awards].reverse() } });
    expect(canonicalSerialize(qualify(reversed, observation).inventory)).toBe(canonicalSerialize(inventory));
  });

  it("admits complete no-election and no-deduction branches with or without an SSA installment", () => {
    for (const award of [false, true]) {
      const p = publishers();
      const f = p.author("2026-06", [{ elected: [], ssaParts: [], award }]);
      p.resetMeter();
      const { inventory } = qualify(f.ref);
      expect(inventory.householdTotal.equals(money("0"))).toBe(true);
      expect(inventory.obligations).toEqual([]);
      expect(inventory.excluded).toHaveLength(6);
      expectInstallments(inventory, f);
      expect(p.meter.a1.reads).toBe(award ? 3 : 0);
      for (const key of legalPorts) expect(p.meter[key].reads).toBe(0);
      const bankOnly = publishers().author("2026-06", [{ ssaParts: [], award }]);
      const bankInventory = qualify(bankOnly.ref).inventory;
      expect(bankInventory.obligations.map(row => row.route.kind)).toEqual(["BANK", "BANK"]);
      expectInstallments(bankInventory, bankOnly);
    }
    const p = publishers();
    const { ref } = p.author("2026-06", [{ elected: [] }]);
    p.controls.a1 = () => undefined;
    refuse(() => qualify(ref));
  });

  it("admits an explicit zero SSA term and exactly exhausted gross, then rejects excess aggregate deductions", () => {
    const zero = publishers().author("2026-06", [{ surcharge: { b: "0", d: "30" }, base: { part_b: "0" } }]);
    const zeroInventory = qualify(zero.ref).inventory;
    expect(zeroInventory.obligations[0]).toMatchObject({ zero: true, route: { kind: "SSA" },
      evidenceDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) });
    expectInstallments(zeroInventory, zero);
    const exhausted = publishers().author("2026-06", [{ gross: "200", ssaParts: ["part_b", "part_d"] }]);
    const exhaustedInventory = qualify(exhausted.ref).inventory;
    expect(exhaustedInventory.householdTotal.equals(money("200"))).toBe(true);
    expectInstallments(exhaustedInventory, exhausted);
    expect(exhaustedInventory.ssaInstallments[0]!.grossAmount.minus(exhaustedInventory.householdTotal).isZero()).toBe(true);
    const oversubscribed = publishers().author("2026-06", [{ gross: "199.99", ssaParts: ["part_b", "part_d"] }]);
    expect(() => qualify(oversubscribed.ref)).toThrow("Aggregate Medicare deduction exceeds qualified A1 gross");
    const otherPart = publishers().author("2026-06", [{ elected: ["part_a"], ssaParts: ["part_a"], base: { part_a: "10" } }]);
    refuse(() => qualify(otherPart.ref));
  });

  it("commits same-dollar changes in independently sourced obligations and A1 quotes", () => {
    const p = publishers();
    const f = p.author();
    const original = qualify(f.ref).inventory;
    const sourcePublication = "private source fixture ".repeat(1000);
    const routeRef = f.republish(changedRequest(r => ({ ...r, premiums: { ...r.premiums,
      coverages: r.premiums.coverages.map(c => ({ ...c, route: { ...c.route,
        evidence: { ...c.route.evidence, sourcePublication } } })) } }))(f.doc.document));
    const changedRoute = qualify(routeRef).inventory;
    for (const [i, row] of changedRoute.obligations.entries()) {
      expect(row.memberObligation.equals(original.obligations[i]!.memberObligation)).toBe(true);
      expect(row.evidenceDigest).not.toBe(original.obligations[i]!.evidenceDigest);
    }
    expect(JSON.stringify(changedRoute)).not.toContain("private source fixture");
    const updatedReturn = p.author("2026-06", [{ magi: "101" }]);
    const changedReturn = qualify(updatedReturn.ref).inventory;
    for (const [i, row] of changedReturn.obligations.entries()) {
      expect(row.surcharge.equals(original.obligations[i]!.surcharge)).toBe(true);
      expect(row.evidenceDigest).not.toBe(original.obligations[i]!.evidenceDigest);
    }
    const ssaEvidenceVersion = "new-entitlement-evidence";
    const updated = p.author("2026-06", [{ ssaEvidenceVersion }]);
    p.controls.a1 = history => {
      expect(history.originals).toHaveLength(1);
      const { evidence, award } = history.originals[0]!.recipient.quotes[0]!;
      expect(evidence.source.version).toBe(ssaEvidenceVersion);
      for (const source of [award.calendarSource, award.quote!.source, award.cola!.source,
        award.verifiedAward!.source, ...award.cola!.changes.map(change => change.source)]) {
        expect(source).toEqual(evidence.source);
      }
      return history;
    };
    const changedAward = qualify(updated.ref).inventory;
    expect(updated.payments[0]!.quotedAward.calendarSource.version).toBe(ssaEvidenceVersion);
    const [prior] = original.ssaInstallments, [next] = changedAward.ssaInstallments;
    expect(next!.grossAmount.equals(prior!.grossAmount)).toBe(true);
    expect(next!.paymentClaimId).toBe(prior!.paymentClaimId);
    expect(next!.ssaOriginalDigest).not.toBe(prior!.ssaOriginalDigest);
    expect(next!.quotedAwardDigest).not.toBe(prior!.quotedAwardDigest);
    expect(Object.isFrozen(changedAward.ssaInstallments)).toBe(true);
    expect(Object.isFrozen(next)).toBe(true);
    expect(Reflect.set(next!, "awardId", "mutated")).toBe(false);
    expect(Reflect.set(changedAward.obligations[0]!, "evidenceDigest", "mutated")).toBe(false);
    expectInstallments(changedAward, updated);
  });

  it("refuses an A1 installment when only the entitlement evidence source version changes", () => {
    const p = publishers();
    const original = p.authorSsaOriginal(july, person(), "1500");
    const entitlement = original.recipient.quotes[0]!;
    const evidence = { ...entitlement.evidence, source: { ...entitlement.evidence.source, version: "mixed-evidence" } };
    const revised = { ...original, recipient: { ...original.recipient, quotes: [{ ...entitlement, evidence }] } };
    p.controls.a1 = history => ({ ...history, originals: [revised] });
    const binding = pin(revised);
    const result = bindSsaOriginals({ householdId: household, knownAt: civilDate("2026-07-15"),
      dataCutoff: binding.dataCutoff, horizon: july, pins: [binding] }, [p.a1]);
    expect(result.coverage).toMatchObject([{ coverage: "incomplete", diagnosticCodes: ["SOURCE_MIX"] }]);
    expect(result.originals).toEqual([]);
    expect(result.installments).toEqual([]);
  });

  const cases: Record<string, (doc: MedicareRouteOriginalDocument) => MedicareRouteOriginalDocument> = {
    "missing elected premium": changedRequest(r => ({ ...r, premiums: { ...r.premiums, coverages: r.premiums.coverages.slice(1) } })),
    "renamed coverage": changedRequest(r => ({ ...r, premiums: { ...r.premiums,
      coverages: r.premiums.coverages.map(c => ({ ...c, id: c.id + ":renamed" })) } })),
    "extra premium on the other route for the same Part": changedRequest(r => {
      const [b, d] = r.premiums.coverages;
      return { ...r, premiums: { ...r.premiums, coverages: [...r.premiums.coverages,
        { ...b!, id: "duplicate-b", planId: "duplicate-plan", route: d!.route }] } };
    }),
    "two route addresses on one premium": changedRequest(r => ({ ...r, premiums: { ...r.premiums,
      coverages: r.premiums.coverages.map(c => ({ ...c, route: { ...c.route, sourceAccountId: bank() } })) } })),
    "wrong BANK account": changedRequest(r => ({ ...r, banks: r.banks.map(b => ({ ...b, accountId: bank(1) })) })),
    "foreign payer": changedRequest(r => ({ ...r, premiums: { ...r.premiums,
      coverages: r.premiums.coverages.map(c => c.route.kind === "aftertax_bank"
        ? { ...c, route: { ...c.route, payerId: person(1) } } : c) } })),
    "wrong SSA term coverage": changedRequest(r => ({ ...r, deductionTerms: r.deductionTerms.map(t => ({ ...t, coverageId: "other" })) })),
    "wrong SSA term award": changedRequest(r => ({ ...r, deductionTerms: r.deductionTerms.map(t => ({ ...t, benefitId: "other" })) })),
    "wrong SSA term beneficiary": changedRequest(r => ({ ...r, deductionTerms: r.deductionTerms.map(t => ({ ...t, personId: person(1) })) })),
    "wrong SSA term amount": changedRequest(r => ({ ...r, deductionTerms: r.deductionTerms.map(t => ({ ...t, permittedAmount: money("80.01") })) })),
    "missing SSA term": changedRequest(r => ({ ...r, deductionTerms: [] })),
    "duplicate SSA term": changedRequest(r => ({ ...r, deductionTerms: [...r.deductionTerms, r.deductionTerms[0]!] })),
    "unused SSA term": changedRequest(r => ({ ...r, deductionTerms: [...r.deductionTerms,
      { ...r.deductionTerms[0]!, start: civilDate("2026-07-01"), endExclusive: civilDate("2026-08-01") }] })),
    "same-dollar award worker substitution": changedRequest(r => ({ ...r, awards: r.awards.map(a => ({ ...a, workerRecordPersonId: "other" })) })),
    "same-dollar award source substitution": changedRequest(r => ({ ...r, awards: r.awards.map(a =>
      ({ ...a, calendarSource: { ...a.calendarSource, version: "replacement" } })) })),
    "aggregate SSA deduction instruction": changedRequest(r => ({ ...r, awards: r.awards.map(a =>
      ({ ...a, medicareDeduction: { amount: money("80"), source: a.calendarSource } })) })),
    "missing peer enrollment": changedRequest(r => ({ ...r, irmaa: { ...r.irmaa, enrollments: r.irmaa.enrollments.slice(0, 1) } })),
    "conflicting peer enrollment": changedRequest(r => ({ ...r, irmaa: { ...r.irmaa, enrollments: [...r.irmaa.enrollments,
      { ...r.irmaa.enrollments[1]!, planId: "other" }] } })),
    "same-dollar peer enrollment lineage": changedRequest(r => ({ ...r, irmaa: { ...r.irmaa,
      enrollments: r.irmaa.enrollments.map(e => ({ ...e, source: { ...e.source, ruleSnapshotId: "replacement" } })) } })),
    "same-dollar MAGI change": changedRequest(r => ({ ...r, irmaa: { ...r.irmaa,
      histories: r.irmaa.histories.map(h => ({ ...h, magi: money("101") })) } })),
    "same-dollar filing and table change": changedRequest(r => ({ ...r, irmaa: { ...r.irmaa,
      histories: r.irmaa.histories.map(h => ({ ...h, filingStatus: "joint" })),
      rules: r.irmaa.rules.map(rule => ({ ...rule, tables: rule.tables.map(t => ({ ...t, filingStatus: "joint" })) })) } })),
    "same-dollar tier substitution": changedRequest(r => ({ ...r, irmaa: { ...r.irmaa,
      rules: r.irmaa.rules.map(rule => ({ ...rule, tables: rule.tables.map(t =>
        ({ ...t, tiers: t.tiers.map(tier => ({ ...tier, id: "replacement-tier" })) })) })) } })),
    "contradictory death": changedRequest(r => ({ ...r, irmaa: { ...r.irmaa,
      deaths: [{ personId: person(), effectiveAt: r.irmaa.period.start, source: source("death_record") }] } })),
    "contradictory eligibility": changedRequest(r => ({ ...r, premiums: { ...r.premiums, coverages: r.premiums.coverages.map(c =>
      ({ ...c, eligibility: [...c.eligibility, { ...c.eligibility[0]!, eligible: false }] })) } })),
    "unused IRMAA pin": d => ({ ...d, irmaaPins: [...d.irmaaPins, d.irmaaPins[0]!] }),
    "unused A1 pin": d => ({ ...d, ssaPins: [...d.ssaPins, d.ssaPins[0]!] }),
    "wrong cutoff on the legal pin": d => ({ ...d, irmaaPins: d.irmaaPins.map(p =>
      ({ ...p, query: { ...p.query, knownAt: observation.dataCutoff } })) }),
    "wrong birth date on the legal pin": d => ({ ...d, irmaaPins: d.irmaaPins.map(p =>
      ({ ...p, query: { ...p.query, birthDate: civilDate("1950-01-03") } })) }),
  };

  for (const [label, edit] of Object.entries(cases)) it("refuses " + label, () => {
    const f = publishers().author();
    refuse(() => qualify(f.republish(edit(f.doc.document))));
  });

  it("reconstructs a serialized reference using fresh independent reads", () => {
    const p = publishers();
    const f = p.author();
    const before = qualify(f.ref);
    const wire: MedicareRouteOriginalReference = JSON.parse(JSON.stringify(f.ref));
    p.resetMeter();
    expect(canonicalSerialize(qualify(wire, observation).inventory)).toBe(canonicalSerialize(before.inventory));
    expect(p.meter.route.reads).toBe(4);
    expect(p.meter.a1.reads).toBe(6);
    refuse(() => qualify({ ...wire, digest: "sha256:" + "0".repeat(64) }));
    refuse(() => qualify({ ...wire, publisherId: "unregistered" }));
    refuse(() => qualify({ ...wire, sourceId: "substitute" }));
    refuse(() => qualify({ ...wire, query: { ...wire.query, period: { ...wire.query.period, start: civilDate("2026-06-02") } } }));
    refuse(() => qualify(wire, { ...observation, dataCutoff: instant("2025-12-31T00:00:00.000Z") }));
    refuse(() => qualify(wire, { ...observation, asOf: cutoff }));
    refuse(() => qualify(publishers({ registerSsa: false }).author().ref));
    refuse(() => qualify(publishers({ registerLegal: false }).author().ref));
    const missing = { ...wire };
    Reflect.deleteProperty(missing, "historyDigest");
    expect(() => qualify(missing)).toThrow("Malformed route reference");
    expect(() => qualify({ ...wire, historyDigest: "not-a-digest" })).toThrow("Malformed route reference");
    expect(() => qualify({ ...wire, historyDigest: wire.digest })).toThrow("Pinned route history digest mismatch");
  });

  const historyEdits: Record<string, (older: MedicareRouteOriginalPublication, selected: MedicareRouteOriginalPublication) =>
    MedicareRouteOriginalPublication[]> = {
    "omitted older revision": (_, selected) => [selected],
    "same-dollar rewrite of an older revision": (older, selected) => [{
      ...older, document: changedRequest(r => ({ ...r, premiums: { ...r.premiums, coverages: r.premiums.coverages.map(c =>
        ({ ...c, route: { ...c.route, evidence: { ...c.route.evidence, version: "rewritten" } } })) } }))(older.document),
    }, selected],
    "added earlier revision": (older, selected) => {
      const at = instant("2025-11-25T00:00:00.000Z");
      return [{ ...older, revisionId: "R-minus-1", publishedAt: at, knownAt: at }, older, selected];
    },
  };
  for (const [label, edit] of Object.entries(historyEdits)) it("refuses pinned history with " + label, () => {
    const p = publishers();
    const f = p.author();
    const at = instant("2025-12-01T00:00:00.000Z");
    const older = { ...f.doc, revisionId: "R0", publishedAt: at, knownAt: at };
    f.history([older, f.doc]);
    const selectedBytes = canonicalSerialize(f.doc);
    const original = p.address(f.query, f.doc);
    const admitted = qualify(original);
    const wire: MedicareRouteOriginalReference = JSON.parse(JSON.stringify(original));
    expect(qualify(wire, observation).inventory).toEqual(admitted.inventory);

    f.history(edit(older, f.doc));
    for (const coordinates of [f.query, { ...f.query, ...observation }]) {
      const answer = p.route.readOriginals(coordinates)!;
      expect(answer).toMatchObject({ query: coordinates, completeness: "complete", checkedAt: coordinates.asOf,
        completeThrough: coordinates.dataCutoff, activeRevisionId: wire.revisionId });
      const selected = answer.originals.find(o => o.revisionId === wire.revisionId)!;
      expect(canonicalSerialize(selected)).toBe(selectedBytes);
      expect(medicareRouteOriginalDigest(selected)).toBe(wire.digest);
    }
    expect(() => qualify(wire)).toThrow("Pinned route history digest mismatch");
    expect(() => qualify(wire, observation)).toThrow("Pinned route history digest mismatch");
    expect(admitted.verify).toThrow("Route inventory changed during observation");
  });

  it("validates raw nested route records without invoking accessors", () => {
    const p = publishers();
    const { doc, ref } = p.author();
    const copy = (): MedicareRouteOriginalPublication => ({ ...doc, document: changedRequest(r => ({
      ...r, premiums: { ...r.premiums, coverages: r.premiums.coverages.map(c =>
        ({ ...c, quote: { ...c.quote, schedule: { ...c.quote.schedule } } })) },
    }))({ ...doc.document }) });
    const selectors: ((publication: MedicareRouteOriginalPublication) => object)[] = [
      publication => publication,
      publication => publication.document,
      publication => publication.document.request.premiums.coverages[0]!.quote.schedule,
    ];
    for (const select of selectors) {
      for (const key of ["hidden", Symbol("extra")]) {
        p.controls.route = inventory => {
          const raw = copy();
          Object.defineProperty(select(raw), key, { value: true, enumerable: typeof key === "symbol" });
          return { ...inventory, originals: [raw] };
        };
        expect(() => qualify(ref)).toThrow("Unexpected field in route original contract");
      }
    }
    let reads = 0;
    p.controls.route = inventory => {
      const raw = copy();
      const { schedule } = raw.document.request.premiums.coverages[0]!.quote;
      const { anchor } = schedule;
      Object.defineProperty(schedule, "anchor", { enumerable: true, get: () => { reads++; return anchor; } });
      return { ...inventory, originals: [raw] };
    };
    expect(() => qualify(ref)).toThrow("Unexpected field in route original contract");
    expect(reads).toBe(0);
    delete p.controls.route;
    const rawQuery = { ...ref.query, period: { ...ref.query.period } };
    Object.defineProperty(rawQuery.period, "start", { enumerable: true, get: () => { reads++; return ref.query.period.start; } });
    expect(() => qualify({ ...ref, query: rawQuery })).toThrow("Unexpected field in route original contract");
    expect(reads).toBe(0);
    expect(qualify(ref).inventory.householdTotal.equals(money("200"))).toBe(true);
  });

  it("refuses empty, stale, foreign, ambiguous, withdrawn and malformed publisher responses", () => {
    const p = publishers();
    const f = p.author();
    const edits: NonNullable<typeof p.controls.route>[] = [
      () => undefined,
      i => ({ ...i, originals: [] }),
      i => ({ ...i, completeThrough: observation.dataCutoff }),
      i => ({ ...i, publisherId: "other" }),
      i => ({ ...i, query: { ...i.query, householdId: "other" } }),
      i => ({ ...i, unexpected: true }),
      i => ({ ...i, originals: [...i.originals, { ...f.doc, sourceId: "competitor", revisionId: "other" }] }),
      i => ({ ...i, originals: [...i.originals, { ...f.doc, revisionId: "tie" }] }),
      i => ({ ...i, originals: [{ ...f.doc, status: "withdrawn" }] }),
      i => ({ ...i, originals: [{ ...f.doc, knownAt: observation.dataCutoff }] }),
      () => { throw new Error("source unavailable"); },
    ];
    for (const route of edits) {
      p.controls.route = route;
      refuse(() => qualify(f.ref));
    }
  });

  it("refuses a publication after its earliest event even when it precedes cutoff", () => {
    const p = publishers();
    const f = p.author("2026-06", [{ elected: [], award: false }]);
    const knownAt = instant("2026-06-02T00:00:00.000Z");
    const late = { ...f.doc, publishedAt: knownAt, knownAt };
    f.history([late]);
    expect(() => qualify(p.address({ ...f.query, ...observation }, late))).toThrow("earliest applicable event");
  });

  it("refuses a route replacement, SSA amendment, legal revision and empty-to-grant amendment at the current observation", () => {
    const amendment = instant("2026-06-20T00:00:00.000Z");
    const p = publishers();
    const f = p.author();
    p.controls.a1 = history => history.query.dataCutoff === observation.dataCutoff.slice(0, 10) ? {
      ...history, revisions: [{ originalId: history.originals[0]!.originalId, revisionId: "new",
        kind: "amended", knownAt: civilDate("2026-06-20"), publishedAt: civilDate("2026-06-20") }],
    } : history;
    refuse(() => qualify(f.ref, observation));
    delete p.controls.a1;
    p.controls.beforeLegal = (kind, query) => {
      if (kind === "returns" && query.knownAt === observation.dataCutoff) {
        const key = p.legalKey(query), docs = p.legalBook.get(key)!;
        const prior = docs.returns[0]!;
        p.legalBook.set(key, { ...docs, returns: [{ ...prior, knownAt: amendment, claimId: "new-return-identity" }] });
      }
    };
    refuse(() => qualify(f.ref, observation));

    const grantPublisher = publishers(), other = publishers();
    const original = grantPublisher.author(), granted = other.author("2026-06", [{ grant: true }]);
    grantPublisher.controls.beforeLegal = (kind, query) => {
      if (kind === "determinations" && query.knownAt === observation.dataCutoff) {
        const key = grantPublisher.legalKey(query), docs = grantPublisher.legalBook.get(key)!;
        const next = other.legalBook.get(other.legalKey(granted.doc.document.irmaaPins[0]!.query))!.determinations[0]!;
        grantPublisher.legalBook.set(key, { ...docs, determinations: [{ ...next, publishedAt: amendment, knownAt: amendment }] });
      }
    };
    refuse(() => qualify(original.ref, observation));
    original.history([original.doc, { ...original.doc, revisionId: "later", publishedAt: amendment, knownAt: amendment }]);
    expect(() => qualify(original.ref, observation)).toThrow("route inventory changed");
    original.history([original.doc, { ...original.doc, revisionId: "withdrawal", status: "withdrawn",
      publishedAt: amendment, knownAt: amendment }]);
    expect(() => qualify(original.ref, observation)).toThrow("withdrawn Medicare route original");
  });

  it("admits the same June installment when the independent A1 history adds a later-known July original", () => {
    const p = publishers();
    const f = p.author();
    const june = qualify(f.ref).inventory;
    const julyOriginal = p.authorSsaOriginal(july, person(), "1600", civilDate("2026-06-20"));
    const observed = new Map<string, string[]>();
    p.controls.a1 = history => {
      expect(history.completeness).toBe("complete");
      expect(history.completeThrough).toBe(history.query.dataCutoff);
      observed.set(history.query.dataCutoff, history.originals.map(o => o.originalId));
      return history;
    };
    p.resetMeter();
    expect(qualify(f.ref, observation).inventory).toEqual(june);
    const juneId = f.doc.document.ssaPins[0]!.originalId;
    expect([...observed.values()]).toEqual([[juneId], [juneId, julyOriginal.originalId]]);
    expect(p.meter.a1.reads).toBe(6);
  });

  it("selects the exact overlapping A1 pin when an earlier-listed disjoint original shares its address", () => {
    const p = publishers();
    const f = p.author();
    const june = qualify(f.ref).inventory;
    const julyOriginal = p.authorSsaOriginal(july, person(), "1600", civilDate("2026-06-20"));
    p.controls.a1 = history => {
      const [selected] = history.originals;
      if (history.originals.length === 1) return history;
      return { ...history, originals: [{ ...julyOriginal, sourceId: selected!.sourceId, originalId: selected!.originalId }, selected!] };
    };
    expect(qualify(f.ref, observation).inventory).toEqual(june);
  });

  it.each(["overlapping original", "same-dollar replacement", "withdrawn original", "unrelated amendment"] as const)(
    "refuses a later A1 %s", change => {
      const p = publishers();
      const f = p.author();
      const knownAt = civilDate("2026-06-20");
      const julyOriginal = p.authorSsaOriginal(july, person(), "1500", knownAt);
      p.controls.a1 = history => {
        if (history.query.dataCutoff < knownAt) return history;
        const [selected] = history.originals;
        switch (change) {
          case "overlapping original":
            return { ...history, originals: [...history.originals, { ...julyOriginal, eventPeriod: f.query.period }] };
          case "same-dollar replacement":
            return { ...history, originals: [{ ...selected!, version: "same-dollar-replacement" }, julyOriginal] };
          case "withdrawn original":
            return { ...history, originals: [{ ...selected!, status: "withdrawn" }, julyOriginal] };
          case "unrelated amendment":
            return { ...history, revisions: [{ originalId: julyOriginal.originalId, revisionId: "july-amendment",
              kind: "amended", publishedAt: knownAt, knownAt }] };
        }
      };
      expect(qualify(f.ref).inventory.householdTotal.equals(money("200"))).toBe(true);
      expect(() => qualify(f.ref, observation)).toThrow("Independent A1 installment was not admitted");
    });

  it("rereads full A1 history even when the changed original is outside the selected month", () => {
    const p = publishers();
    const f = p.author();
    const julyOriginal = p.authorSsaOriginal(july, person(), "1500", civilDate("2026-06-20"));
    const admitted = qualify(f.ref, observation);
    p.controls.a1 = history => ({ ...history, originals: history.originals.filter(o => o !== julyOriginal) });
    expect(admitted.verify).toThrow("A1 history changed during observation");
  });

  it("refuses changes before route, SSA and legal rereads", () => {
    const p = publishers();
    const f = p.author();
    p.resetMeter();
    p.controls.route = (inventory, count) => count === 1 ? inventory : undefined;
    refuse(() => qualify(f.ref));
    delete p.controls.route;
    p.resetMeter();
    p.controls.a1 = (history, count) => count < 3 ? history : { ...history, originals: [] };
    refuse(() => qualify(f.ref));
    delete p.controls.a1;
    for (const target of legalPorts) {
      const legal = publishers();
      const { ref } = legal.author("2026-06", [{ grant: target === "lifeEvents" }]);
      legal.resetMeter();
      legal.controls.beforeLegal = (kind, query, count) => {
        if (kind === target && count === 5) legal.legalBook.delete(legal.legalKey(query));
      };
      refuse(() => qualify(ref));
      expect(legal.meter[target].reads).toBeGreaterThanOrEqual(5);
    }
  });

  it("freezes bound readers and emitted data while permitting reordered source inventories", () => {
    const p = publishers();
    const f = p.author();
    const earlierAt = instant("2025-12-01T00:00:00.000Z");
    const earlier = { ...f.doc, revisionId: "earlier", publishedAt: earlierAt, knownAt: earlierAt };
    const history = [f.doc, earlier];
    f.history(history);
    const ref = p.address(f.query, f.doc);
    const accepted = qualify(ref);
    history.reverse();
    p.route.readOriginals = () => undefined;
    p.a1.readOriginals = () => undefined;
    refuse(() => registerMedicareRouteOriginalProvider(p.route));
    accepted.verify();
    const { request: r } = f.doc.document;
    const reorderedDocument = { ...f.doc.document, irmaaPins: [...f.doc.document.irmaaPins].reverse(), request: {
      ...r, premiums: { ...r.premiums, coverages: [...r.premiums.coverages].reverse() },
      irmaa: { ...r.irmaa, enrollments: [...r.irmaa.enrollments].reverse() },
      inventories: r.inventories.map(i => ({ ...i, parts: [...i.parts].reverse(), surcharges: [...i.surcharges].reverse() })),
    } };
    const reordered = { ...f.doc, document: reorderedDocument };
    f.history([earlier, reordered]);
    expect(ref.digest).toBe(f.ref.digest);
    expect(p.address(f.query, reordered)).toEqual(ref);
    expect(canonicalSerialize(qualify(ref).inventory)).toBe(canonicalSerialize(accepted.inventory));
    expect(Object.isFrozen(accepted.inventory.obligations[0]!.route)).toBe(true);
    const fresh = qualify(ref);
    p.controls.route = (i: MedicareRouteOriginalInventory) => ({ ...i, originals: i.originals.map(o => ({ ...o,
      document: { ...o.document, request: { ...r, premiums: { ...r.premiums, coverages: r.premiums.coverages.map(c =>
        ({ ...c, route: { ...c.route, evidence: { ...c.route.evidence, version: "same-dollar-replacement" } } })) } } } })) });
    refuse(fresh.verify);
    expect(accepted.inventory.excluded.every(row => row.reason === "source-excluded")).toBe(true);
    expect(accepted.inventory.householdTotal.equals(money("200"))).toBe(true);
  });

  it("bounds publisher reads, source bytes and compact partition bytes over 1/12/24 months", () => {
    const run = (months: number) => {
      const totals = { output: 0, reads: { route: 0, a1: 0, rules: 0, enrollments: 0, returns: 0, determinations: 0, lifeEvents: 0 },
        bytes: { route: 0, a1: 0, rules: 0, enrollments: 0, returns: 0, determinations: 0, lifeEvents: 0 } };
      for (let n = 0; n < months; n++) {
        const p = publishers();
        const month = String(2026 + Math.floor(n / 12)) + "-" + String(n % 12 + 1).padStart(2, "0");
        const { ref } = p.author(month, [{ grant: false }, { grant: true }]);
        p.resetMeter();
        const output = JSON.stringify(qualify(ref).inventory);
        expect(output).not.toMatch(/cms_irmaa|taxReturnRef|withholding|verifiedAward|candidateDigest|ssaPins/);
        totals.output += Buffer.byteLength(output);
        for (const key of ["route", "a1", ...legalPorts] as const) {
          totals.reads[key] += p.meter[key].reads;
          totals.bytes[key] += p.meter[key].bytes;
        }
      }
      return totals;
    };
    const one = run(1), twelve = run(12), twentyFour = run(24);
    expect(one.reads).toEqual({ route: 2, a1: 6, rules: 12, enrollments: 12, returns: 6, determinations: 12, lifeEvents: 6 });
    for (const key of ["route", "a1", ...legalPorts] as const) {
      expect(twelve.reads[key]).toBe(12 * one.reads[key]);
      expect(twentyFour.reads[key]).toBe(24 * one.reads[key]);
      expect(twentyFour.bytes[key]).toBeLessThanOrEqual(2.1 * twelve.bytes[key]);
    }
    expect(twentyFour.output).toBeLessThanOrEqual(2.1 * twelve.output);
  });
});
