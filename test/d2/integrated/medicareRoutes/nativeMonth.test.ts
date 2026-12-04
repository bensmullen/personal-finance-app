import { afterEach, describe, expect, it } from "vitest";
import { ValidationError } from "../../../../src/diagnostics/index.js";
import { domainId } from "../../../../src/identity/index.js";
import { canonicalSerialize, runId, scenarioId } from "../../../../src/simulation/run.js";
import {
  prepareMedicareRouteMonthDescriptor as prepare, qualifyMedicareRouteMonthDescriptor as qualify,
  type MedicareRouteMonthDescriptor,
} from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { irmaaOriginalDigest, proposeOriginalIrmaa } from "../../../../src/simulation/d2/health/medicare/originalBinding/index.js";
import { instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { bank, fixture, household, person, uuid } from "../medicareBank/scenario.js";
import { bankOnCollectionDay, nativeMonthBook } from "./nativeMonthScenario.js";
import { legalPorts, observation } from "./scenario.js";

const book = nativeMonthBook();
const first = book.author();
const inverse = book.author("2026-06", [{ ssaParts: ["part_d"], bankPayer: 1 }, { grant: true }]);
const none = book.author("2026-06", [{ elected: [] }]);
const noEvents = book.author("2026-06", [{ elected: [], award: false }]);
const bankOnly = book.author("2026-06", [{ ssaParts: [] }]);
const zero = book.author("2026-06", [{ base: { part_b: "0", part_d: "0" }, surcharge: { b: "0", d: "0" } }]);
const zeroPeer = book.author("2026-06", [{ base: { part_b: "0", part_d: "90" }, surcharge: { b: "0", d: "30" } }]);
const exhausted = book.author("2026-06", [{ gross: "80" }]);
const partA = [{ elected: ["part_b", "part_a"] as const, base: { part_b: "60", part_a: "10" }, gross: "80" }];
const nonIrmaa = book.author("2026-06", partA, bankOnCollectionDay);
const contention = book.author("2026-06", partA, bankOnCollectionDay, bank);
const growth = Array.from({ length: 24 }, (_, n) =>
  book.author(`${2026 + Math.floor(n / 12)}-${String(n % 12 + 1).padStart(2, "0")}`));
book.install();

const reject = (read: () => unknown) => expect(read).toThrow(ValidationError);
const cold = (d: MedicareRouteMonthDescriptor) => JSON.parse(JSON.stringify(d)) as MedicareRouteMonthDescriptor;
const shaZero = `sha256:${"0".repeat(64)}`;

afterEach(() => {
  for (const key of Object.keys(book.controls) as (keyof typeof book.controls)[]) delete book.controls[key];
});

describe("native Medicare month observation", () => {
  it("reconstructs actual independent event originals with exact conditional economics", () => {
    const { state } = fixture(), before = canonicalSerialize(state);
    first.reset();
    const original = prepare(first.input), { descriptor, plan } = original;
    expect(descriptor).toMatchObject({ version: "medicare-route-month/v1", monthKey: JSON.stringify(["medicare-month", household, "2026-06-01"]),
      reference: first.input.reference, runId: first.input.runId, scenarioId: first.input.scenarioId, eventPlanDigest: plan.digest });
    expect(plan).toMatchObject({ evidenceTier: "conditional", committed: false, postable: false, householdTotal: money("200"),
      netCashCoverage: "incomplete", taxEffectsCoverage: "incomplete" });
    expect(plan.ssa).toMatchObject([{ eventAt: "2026-06-15T00:00:00.000Z", grossAmount: money("1500"),
      conditionalDeduction: money("80"), conditionalNet: money("1420"), deductions: [{ claimId: expect.stringContaining("part_b") }] }]);
    expect(plan.bank).toMatchObject([{ eventAt: "2026-06-03T00:00:00.000Z", amount: money("120"),
      claimId: expect.stringContaining("part_d") }]);
    expect(plan.excluded).toHaveLength(4);
    expect(plan.zero).toEqual([]);
    expect(descriptor.ssa[0]!.ssaOriginal).toMatchObject({ issuer: "SSA", revisionId: "v2", historyDigest: expect.stringMatching(/^sha256:/) });
    expect(descriptor.ssa[0]!.medicareOriginal).toMatchObject({ issuer: "CMS", revisionId: "v2", historyDigest: expect.stringMatching(/^sha256:/) });
    expect(Object.isFrozen(descriptor.bank[0]!.source.original)).toBe(true);
    expect(first.publishers.meter.route.reads).toBe(2);
    const checked = qualify(cold(descriptor), observation);
    expect(checked.descriptor).toEqual(descriptor);
    expect(checked.plan).toEqual(plan);
    checked.verify();
    original.verify();
    expect(first.meter.expense.reads).toBeGreaterThan(2);
    expect(canonicalSerialize(state)).toBe(before);
    const encoded = JSON.stringify({ descriptor, plan });
    expect(encoded).not.toMatch(/"recognition"|"settlement"|"journal"|"paidExpenseBinding"|"taxReturnRef"|"surchargeOriginals"|"deductionTerms"/);
  });

  it("observes legal originals on both event dates with separate candidate digests and the same selected sources", () => {
    const premiumPin = first.document.irmaaPins.find(p => p.query.part === "part_d")!;
    const collection = { ...premiumPin.query, eventAt: instant("2026-06-15T00:00:00.000Z") };
    const byDate = [premiumPin.query, collection].map(query => proposeOriginalIrmaa({
      events: [query], originals: first.publishers.legal, deaths: [],
    }).candidates[0]!);
    expect(irmaaOriginalDigest(byDate[0])).toBe(premiumPin.candidateDigest);
    expect(irmaaOriginalDigest(byDate[1])).not.toBe(premiumPin.candidateDigest);
    expect(byDate[0]!.sources).toEqual(byDate[1]!.sources);
    const dates = new Set<string>();
    book.controls.nativeLegal = query => { dates.add(query.eventAt); return undefined; };
    prepare(first.input);
    expect(dates).toEqual(new Set([collection.eventAt]));
  });

  it("supports inverse routes and another named payer, with deterministic native event order", () => {
    const prepared = prepare(inverse.input);
    expect(prepared.plan.ssa.map(row => row.conditionalDeduction)).toEqual([money("120"), money("80")]);
    expect(prepared.plan.bank.find(row => row.personId === person())).toMatchObject({
      payerId: person(1), bankAccountId: bank(1), amount: money("80"),
    });
    const reversed = prepare({ ...inverse.input, ssa: [...inverse.input.ssa].reverse(), bank: [...inverse.input.bank].reverse() });
    expect(reversed.descriptor).toEqual(prepared.descriptor);
    expect(reversed.plan).toEqual(prepared.plan);
    expect(prepare(nonIrmaa.input).plan.bank).toMatchObject([{ amount: money("10"), eventAt: "2026-06-15T00:00:00.000Z" }]);
    reject(() => prepare(contention.input));
  });

  it("keeps no-election, BANK-only, sourced-zero and fully deducted installments conditional", () => {
    expect(prepare(noEvents.input).plan).toMatchObject({ ssa: [], bank: [], zero: [], excluded: expect.any(Array) });
    expect(prepare(none.input).plan).toMatchObject({
      ssa: [{ conditionalDeduction: money("0"), conditionalNet: money("1500"), deductions: [] }], bank: [], zero: [],
    });
    expect(prepare(bankOnly.input).plan.ssa[0]).toMatchObject({ conditionalNet: money("1500"), deductions: [] });
    const empty = prepare(zero.input).plan;
    expect(empty.bank).toEqual([]);
    expect(empty.ssa[0]!.deductions).toEqual([]);
    expect(empty.zero).toMatchObject([{ collectionAt: "2026-06-15", route: { kind: "SSA" } },
      { collectionAt: "2026-06-03", route: { kind: "BANK" } }]);
    expect(prepare(exhausted.input).plan.ssa[0]!.conditionalNet).toEqual(money("0"));
    expect(prepare(zeroPeer.input).plan.bank).toHaveLength(1);
    book.controls.expense = expense => "pin" in expense ? { ...expense, peerPins: [] } : expense;
    reject(() => prepare(zeroPeer.input));
  });

  it("requires complete strict address and retained descriptor records", () => {
    const { input } = first;
    const s = input.ssa[0]!, b = input.bank[0]!, expected = prepare(input).descriptor;
    for (const bad of [
      { ...input, ssa: [] }, { ...input, ssa: [s, s] }, { ...input, bank: [] }, { ...input, bank: [b, b] },
      { ...input, ssa: [{ ...s, paymentClaimId: "foreign" }] }, { ...input, bank: [{ ...b, claimId: "foreign" }] },
      { ...input, bank: [{ ...b, expenseId: domainId("expense", uuid(999)) }] },
      { ...input, ssa: [{ ...s, medicarePublisherId: "unpaired" }] },
      { ...input, ssa: [{ ...s, bankAccountId: bank(1) }] },
      { ...input, runId: runId(uuid(8)) }, { ...input, scenarioId: scenarioId(uuid(8)) },
      { ...input, scenarioId: "invalid" as typeof input.scenarioId },
      { ...input, confirmation: undefined }, { ...input, ssa: new Array(1) },
      { ...input, reference: { ...input.reference, historyDigest: shaZero } },
      { ...zero.input, bank: [b] },
    ]) reject(() => prepare(bad));
    const accessor = { ...s };
    let access = 0;
    Object.defineProperty(accessor, "paymentClaimId", { get: () => { access++; return s.paymentClaimId; } });
    reject(() => prepare({ ...input, ssa: [accessor] }));
    expect(access).toBe(0);
    for (const bad of [
      { ...expected, digest: shaZero }, { ...expected, eventPlanDigest: shaZero },
      { ...expected, bank: expected.bank.map(e => ({ ...e, payerId: person(1) })) },
      { ...expected, bank: expected.bank.map(e => ({ ...e, expenseDigest: shaZero })) },
      { ...expected, ssa: expected.ssa.map(e => ({ ...e, ssaOriginal: { ...e.ssaOriginal, historyDigest: shaZero } })) },
      { ...expected, ssa: expected.ssa.map(e => ({ ...e, bankRoute: { ...e.bankRoute, personOwnerId: undefined } })) } as unknown as typeof expected,
    ]) reject(() => qualify(bad));
  });

  it("requires an opted-in non-B/D Medicare expense authority", () => {
    const { input } = nonIrmaa, row = input.bank[0]!;
    prepare(input);
    const doc = book.expectedExpenses.get(row.source.original.sourceId)!;
    const original = { ...row.source.original, publisherId: book.genericPublisher };
    book.expectedExpenses.set(original.sourceId, { ...doc, original: { ...doc.original,
      witness: { ...doc.original.witness, original } } });
    try {
      reject(() => prepare({ ...input, bank: [{ ...row, source: { ...row.source, original } }] }));
      reject(() => prepare({ ...input, bank: [{ ...row, source: { ...row.source, original: { ...original, family: "ssa" } } }] }));
    } finally {
      book.expectedExpenses.set(original.sourceId, doc);
    }
  });

  it("checks the actual SSA award, payable and zero-withholding, plus complete member inventory and instructions", () => {
    const { input } = first;
    const joint = prepare(input).descriptor;
    const tests: NonNullable<typeof book.controls.ssa>[] = [
      inv => undefined,
      inv => ({ ...inv, completeness: "unknown" }),
      inv => ({ ...inv, event: { ...inv.event, personId: person(1) } }),
      inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, status: "withdrawn" })) }),
      inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, document: { ...o.document,
        award: { ...o.document.award, originalId: "different-A1" } } })) }),
      inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, document: { ...o.document,
        payableSource: { ...o.document.payableSource, scopeId: "different-payable" } } })) }),
      inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, document: { ...o.document,
        withholding: { ...o.document.withholding, amount: money("1") } } })) }),
    ];
    for (const test of tests) { book.controls.ssa = test; reject(() => prepare(input)); }
    book.controls.ssa = inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, document: { ...o.document,
      withholding: { ...o.document.withholding, source: { ...o.document.withholding.source, version: "different-version" } } } })) });
    reject(() => qualify(cold(joint)));
    delete book.controls.ssa;

    const edits: NonNullable<typeof book.controls.medicare>[] = [
      inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, document: { ...o.document, inventories: [] } })) }),
      inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, document: { ...o.document, instructions: [] } })) }),
      inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, document: { ...o.document,
        surchargeOriginals: o.document.surchargeOriginals.slice(0, 1) } })) }),
      inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, document: { ...o.document,
        instructions: o.document.instructions.map(i => ({ ...i, authorizationSource: { ...i.authorizationSource, version: "wrong" } })) } })) }),
    ];
    for (const edit of edits) { book.controls.medicare = edit; reject(() => prepare(input)); }
  });

  it("refuses same-dollar legal substitutions at the SSA date even with a self-consistent event pin", () => {
    const p = first.publishers;
    const query = first.document.irmaaPins.find(pin => pin.query.part === "part_d")!.query;
    const collection = { ...query, eventAt: instant("2026-06-15T00:00:00.000Z") };
    const changedReturns = { ...p.legal, returns: (...args: Parameters<typeof p.legal.returns>) => {
      const inv = p.legal.returns(...args);
      return inv && { ...inv, originals: inv.originals.map(o => ({ ...o, claimId: "same-value-return" })) };
    } };
    const changedEnrollment = { ...p.legal, enrollments: (...args: Parameters<typeof p.legal.enrollments>) => {
      const inv = p.legal.enrollments(...args);
      return inv && { ...inv, originals: inv.originals.map(o => ({ ...o, issuer: "SSA" as const })) };
    } };
    for (const legal of [changedReturns, changedEnrollment]) {
      const candidate = proposeOriginalIrmaa({ events: [collection], originals: legal, deaths: [] }).candidates[0]!;
      expect(candidate.monthlySurcharge).toEqual(money("30"));
      book.controls.nativeLegal = q => q.coverageId === query.coverageId ? legal : undefined;
      book.controls.medicare = inv => ({ ...inv, originals: inv.originals.map(o => ({ ...o, document: { ...o.document,
        surchargeOriginals: o.document.surchargeOriginals.map(pin => pin.query.part === "part_d"
          ? { ...pin, candidateDigest: irmaaOriginalDigest(candidate) } : pin) } })) });
      reject(() => prepare(first.input));
    }
  });

  it("pins older native history even when the selected revision remains unchanged on both cold reads", () => {
    const descriptor = cold(prepare(first.input, observation).descriptor);
    book.controls.ssa = inv => ({ ...inv, originals: inv.originals.slice(1) });
    reject(() => qualify(descriptor, observation));
    delete book.controls.ssa;
    book.controls.medicare = inv => ({ ...inv, originals: inv.originals.map((o, n) => n === 0 ?
      { ...o, revision: "rewritten-prior-revision" } : o) });
    reject(() => qualify(descriptor, observation));
  });

  it("refuses incomplete expense originals, wrong occurrence and amended sources or permission", () => {
    const { input } = first, result = prepare(input, observation);
    const edits: NonNullable<typeof book.controls.expense>[] = [
      () => undefined,
      doc => ({ ...doc, original: { ...doc.original, occurrenceId: "fake" as typeof doc.original.occurrenceId } }),
      doc => ({ ...doc, original: { ...doc.original, context: { ...doc.original.context, direction: "credit" } } }),
      doc => ({ ...doc, original: { ...doc.original, context: { ...doc.original.context, personId: person(1) } } }),
      doc => ({ ...doc, original: { ...doc.original, checkedAt: observation.asOf } }),
      doc => ({ ...doc, original: { ...doc.original, settlement: { ...doc.original.settlement, traceRefs: [] } } }),
      doc => doc.original.context.asOf === observation.asOf ? { ...doc, original: { ...doc.original,
        witness: { ...doc.original.witness, source: { kind: "organization", id: "changed-publisher-provenance" } } } } : doc,
    ];
    for (const edit of edits) {
      book.controls.expense = edit;
      reject(() => qualify(cold(result.descriptor), observation));
      reject(result.verify);
    }
    delete book.controls.expense;
    book.controls.bank = inv => inv.query.context.asOf !== observation.asOf ? inv : {
      ...inv, originals: inv.originals.map(row => row.kind === "permission" ? { ...row, status: "revoked" } : row),
    };
    reject(() => qualify(cold(result.descriptor), observation));
    delete book.controls.bank;
    book.controls.ssa = inv => inv.checkedAt !== observation.asOf ? inv : { ...inv, originals: [
      ...inv.originals, { ...inv.originals[1]!, revision: "later", knownAt: observation.dataCutoff,
        publishedAt: observation.dataCutoff, status: "withdrawn" },
    ] };
    reject(() => qualify(cold(result.descriptor), observation));
  });

  it("rereads route, A1, legal, SSA, Medicare, expense and BANK after cross-event reconciliation", () => {
    for (const key of ["ssa", "medicare", "bank", "expense"] as const) {
      first.reset();
      book.controls[key] = <T>(value: T, count: number) => count <= (key === "bank" ? 2 : 1) ? value : undefined;
      reject(() => prepare(first.input));
      delete book.controls[key];
    }
    const p = first.publishers;
    first.reset();
    p.controls.route = (inv, count) => count === 1 ? inv : undefined;
    try { reject(() => prepare(first.input)); } finally { delete p.controls.route; }
    first.reset();
    p.controls.a1 = (inv, count) => count < 5 ? inv : undefined;
    try { reject(() => prepare(first.input)); } finally { delete p.controls.a1; }
    first.reset();
    const originalLegal = new Map(p.legalBook);
    p.controls.beforeLegal = (kind, query, count) => {
      if (kind === "returns" && count === 5) p.legalBook.delete(p.legalKey(query));
    };
    try { reject(() => prepare(first.input)); } finally {
      delete p.controls.beforeLegal;
      for (const [key, docs] of originalLegal) p.legalBook.set(key, docs);
    }
    first.reset();
    book.controls.expense = expense => {
      book.controls.ssa = () => undefined;
      return expense;
    };
    reject(() => prepare(first.input));
  });

  it("bounds fixed-size per-month reads and source, descriptor and output bytes over 1/12/24 independent months", () => {
    const run = (length: number) => {
      const totals = { output: 0, descriptor: 0, source: 0 };
      for (const f of growth.slice(0, length)) {
        f.reset();
        const { descriptor, plan } = prepare(f.input);
        const measurements = [...Object.values(f.meter), ...Object.values(f.publishers.meter)];
        expect(f.publishers.meter.route.reads).toBe(2);
        expect(f.publishers.meter.a1.reads).toBeLessThanOrEqual(6);
        for (const key of legalPorts) expect(f.publishers.meter[key].reads).toBeLessThanOrEqual(12);
        expect(Object.values(f.meter).map(x => x.reads)).toEqual([2, 2, 2, 4]);
        totals.source += measurements.reduce((sum, x) => sum + x.bytes, 0);
        totals.descriptor += Buffer.byteLength(JSON.stringify(descriptor));
        totals.output += Buffer.byteLength(JSON.stringify({ descriptor, plan }));
      }
      return totals;
    };
    const one = run(1), twelve = run(12), twentyFour = run(24);
    for (const key of ["output", "descriptor", "source"] as const) {
      expect(twelve[key]).toBeGreaterThan(11 * one[key]);
      expect(twentyFour[key]).toBeLessThanOrEqual(2.1 * twelve[key]);
    }
  });
});
