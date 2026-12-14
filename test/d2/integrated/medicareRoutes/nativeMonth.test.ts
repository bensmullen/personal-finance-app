import { afterEach, describe, expect, it } from "vitest";
import { ValidationError } from "../../../../src/diagnostics/index.js";
import { domainId } from "../../../../src/identity/index.js";
import { calculationTraceId, calculationTraceRef, freezeTraceRefs, type CalculationTraceRef } from "../../../../src/lineage/index.js";
import { claimId } from "../../../../src/semantics/identity.js";
import { householdPaidExpenseBinding } from "../../../../src/state/index.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { attachMedicareBank, type MedicareBankInput } from "../../../../src/simulation/d2/integration/medicareBank/index.js";
import {
  prepareMedicareRouteMonthDescriptor as prepare, qualifyMedicareRouteMonthDescriptor as qualify,
  qualifyMedicareRouteOriginal, type MedicareRouteMonthDescriptor, type MedicareRouteOriginalInventory,
} from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { irmaaOriginalDigest, proposeOriginalIrmaa, type IrmaaOriginals } from "../../../../src/simulation/d2/health/medicare/originalBinding/index.js";
import type { MedicareCoordinationRequest } from "../../../../src/simulation/d2/health/medicare/coordination/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { decimal, money, Ratio } from "../../../../src/values/index.js";
import { bank, fixture, household, person, uuid } from "../medicareBank/scenario.js";
import { nativeIrmaaFixture } from "../medicareBank/irmaaScenario.js";
import { bankOnCollectionDay, nativeMonthBook } from "./nativeMonthScenario.js";
import { legalPorts, observation } from "./scenario.js";

const book = nativeMonthBook();
const first = book.author();
const inverse = book.author("2026-06", [{ ssaParts: ["part_d"], bankPayer: 1 }, { grant: true }]);
const none = book.author("2026-06", [{ elected: [] }]);
const noEvents = book.author("2026-06", [{ elected: [], award: false }]);
const exactCola = book.author("2026-06", [{ elected: [], ssaColaFactor: "1" }]);
const excludedRoster = (memberId: string) => (r: MedicareCoordinationRequest): MedicareCoordinationRequest => ({
  ...r, premiums: { ...r.premiums, memberIds: [memberId] }, irmaa: { ...r.irmaa, personIds: [memberId] },
  inventories: r.inventories.map(row => ({ ...row, personId: memberId })),
});
const bankIdentity = (accountId: string) => (r: MedicareCoordinationRequest): MedicareCoordinationRequest => ({
  ...r, premiums: { ...r.premiums, coverages: r.premiums.coverages.map(row => row.route.kind === "aftertax_bank"
    ? { ...row, route: { ...row.route, sourceAccountId: accountId } } : row) },
  banks: r.banks.map(row => ({ ...row, accountId })),
});
const zeroPartA = [{ elected: ["part_a"] as const, base: { part_a: "0" }, award: false, ssaParts: [] }];
const zeroBankNoAward = book.author("2026-06", zeroPartA);
const invalidCoverage = [
  ...["abstract-person", person().toUpperCase()].map(id =>
    book.author("2026-06", [{ elected: [], award: false }], excludedRoster(id))),
  ...["abstract-account", bank().toUpperCase()].map(id => book.author("2026-06", zeroPartA, bankIdentity(id))),
];
const bankOnly = book.author("2026-06", [{ ssaParts: [] }]);
const standaloneIrmaa = book.author("2026-06", [{ award: false, ssaParts: [],
  base: { part_b: "80.11", part_d: "120.07" }, surcharge: { b: "23.47", d: "12.36" } }]);
const standalonePartA = book.author("2026-06", [{ award: false, ssaParts: [], elected: ["part_a"], base: { part_a: "10.17" } }]);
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
const counterfeitArray = <T>(items: readonly T[]): readonly T[] =>
  Object.create(Array.prototype, Object.getOwnPropertyDescriptors(items as object)) as readonly T[];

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

  it("reobserves exact route values and validates reordered or malformed publisher replies", () => {
    const { publishers, input } = first;
    const { verify } = prepare(input);
    const control = (edit: (quote: MedicareCoordinationRequest["premiums"]["coverages"][number]["quote"]) => unknown) =>
      (inventory: MedicareRouteOriginalInventory): MedicareRouteOriginalInventory => ({ ...inventory,
        originals: inventory.originals.map(original => {
          const { document } = original, { request } = document, { premiums } = request;
          return { ...original, document: { ...document, request: { ...request, premiums: { ...premiums,
            coverages: premiums.coverages.map(coverage => ({ ...coverage, quote: edit(coverage.quote) as typeof coverage.quote })),
          } } } };
        }),
      });
    publishers.controls.route = inventory => ({ ...inventory, originals: inventory.originals.map(original => {
      const { document } = original, { request } = document;
      return { ...original, document: { ...document, irmaaPins: [...document.irmaaPins].reverse(), request: { ...request,
        premiums: { ...request.premiums, coverages: [...request.premiums.coverages].reverse() },
      } } };
    }) });
    expect(verify).not.toThrow();
    publishers.controls.route = control(quote => ({ ...quote, gross: money(quote.gross.amount.toString()) }));
    expect(verify).not.toThrow();
    let accesses = 0;
    try {
      for (const edit of [
        control(quote => ({ ...quote, gross: quote.gross.plus(money("0.00001")) })),
        control(quote => ({ ...quote, extra: true })),
        control(quote => ({ ...quote, [Symbol("extra")]: true })),
        control(quote => Object.defineProperty({ ...quote }, "hidden", { value: true })),
        control(quote => Object.defineProperty({ ...quote }, "gross", { get: () => { accesses++; return quote.gross; } })),
        control(quote => ({ ...quote, gross: { amount: quote.gross.amount, currency: quote.gross.currency } })),
        control(quote => ({ ...quote, gross: Object.freeze(Object.assign(Object.create(Object.getPrototypeOf(quote.gross)), quote.gross)) })),
      ]) {
        const before = publishers.meter.route.reads;
        publishers.controls.route = edit;
        reject(verify);
        expect(publishers.meter.route.reads).toBe(before + 1);
      }
      expect(accesses).toBe(0);
    } finally { delete publishers.controls.route; }
  });

  it("classifies missing and invalid route inventories on independent historical and current rereads", () => {
    const { publishers, input } = first;
    const { descriptor } = prepare(input);
    const check = (read: () => void, message: string, reads: number) => {
      const before = publishers.meter.route.reads;
      let failure: unknown;
      try { read(); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(ValidationError);
      expect((failure as ValidationError).issues).toEqual([expect.objectContaining({
        code: "MEDICARE_ROUTE_ORIGINAL_NOT_ADMITTED", entityType: "medicare_route", severity: "error", message,
      })]);
      expect(publishers.meter.route.reads).toBe(before + reads);
    };
    for (const [at, reads] of [[input.reference.query.asOf, 1], [observation.asOf, 2]] as const) {
      try {
        const { verify } = qualify(descriptor, observation);
        publishers.controls.route = inventory => inventory.query.asOf === at ? undefined : inventory;
        check(verify, "Complete route publisher inventory required", reads);
        check(() => qualify(descriptor, observation), "Complete route publisher inventory required", reads);
        publishers.controls.route = inventory => inventory.query.asOf === at ? { ...inventory, originals: [] } : inventory;
        check(verify, "Incomplete, foreign or stale original route inventory", reads);
        publishers.controls.route = inventory => inventory.query.asOf === at ? { ...inventory,
          originals: inventory.originals.map(original => ({ ...original, status: "withdrawn" })),
        } : inventory;
        check(verify, "Competing, ambiguous or withdrawn Medicare route original", reads);
      } finally { delete publishers.controls.route; }
    }
  });

  it("requires genuine nested route arrays at initial, current and release observations", () => {
    const { publishers, input } = first;
    const { descriptor, verify } = prepare(input, observation);
    const edit = (asOf: typeof observation.asOf, reorder: boolean, counterfeit: boolean) =>
      (inventory: MedicareRouteOriginalInventory): MedicareRouteOriginalInventory => {
        if (inventory.query.asOf !== asOf) return inventory;
        return { ...inventory, originals: inventory.originals.map(original => {
          const { document } = original;
          const irmaaPins = reorder ? [...document.irmaaPins].reverse() : document.irmaaPins;
          return { ...original, document: { ...document, irmaaPins: counterfeit ? counterfeitArray(irmaaPins) : irmaaPins } };
        }) };
      };
    try {
      for (const at of [input.reference.query.asOf, observation.asOf]) {
        publishers.controls.route = edit(at, true, false);
        expect(qualify(descriptor, observation).descriptor).toEqual(descriptor);
        expect(verify).not.toThrow();
        for (const reorder of [false, true]) {
          publishers.controls.route = edit(at, reorder, true);
          expect(() => qualify(descriptor, observation)).toThrow("Expected a route original array");
          expect(verify).toThrow("Expected a route original array");
        }
      }
    } finally { delete publishers.controls.route; }
  });

  it("rejects a same-revision edit inside a reused shallow-frozen publisher reply", () => {
    const { publishers, input } = first;
    let reply: MedicareRouteOriginalInventory | undefined;
    let changePremium: (() => void) | undefined;
    publishers.controls.route = inventory => {
      if (reply !== undefined) return reply;
      const publication = inventory.originals[0]!;
      const premiums = { ...publication.document.request.premiums };
      const request = Object.freeze({ ...publication.document.request, premiums });
      const document = Object.freeze({ ...publication.document, request });
      reply = Object.freeze({ ...inventory, originals: Object.freeze([
        Object.freeze({ ...publication, document }), ...inventory.originals.slice(1),
      ]) });
      changePremium = () => {
        premiums.coverages = premiums.coverages.map(coverage => ({ ...coverage,
          quote: { ...coverage.quote, gross: coverage.quote.gross.plus(money("0.01")) },
        }));
      };
      return reply;
    };
    try {
      const { verify } = prepare(input);
      changePremium!();
      reject(verify);
      reject(() => prepare(input));
    } finally { delete publishers.controls.route; }
  });

  it("refuses a same-revision A1 decimal change on its fresh publisher read", () => {
    const { publishers, input } = exactCola;
    const { verify } = prepare(input);
    const edit = (change: string) => (history: NonNullable<ReturnType<typeof publishers.a1.readOriginals>>) => ({ ...history,
      originals: history.originals.map(original => ({ ...original, recipient: { ...original.recipient,
        quotes: original.recipient.quotes.map(quote => {
          const cola = quote.award.cola!;
          expect(cola.changes).toHaveLength(1);
          return { ...quote, award: { ...quote.award, cola: { ...cola, changes: cola.changes.map(entry => ({
            ...entry, factor: new Ratio(entry.factor.value.plus(decimal(change))),
          })) } } };
        }),
      } })),
    });
    try {
      publishers.controls.a1 = edit("0");
      expect(verify).not.toThrow();
      publishers.controls.a1 = edit("0.000001");
      reject(verify);
    } finally { delete publishers.controls.a1; }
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
    book.controls.nativeLegal = (query, registered) => { dates.add(query.eventAt); return registered; };
    prepare(first.input);
    expect(dates).toEqual(new Set([collection.eventAt]));
    book.controls.nativeLegal = () => undefined;
    reject(() => prepare(first.input));
  });

  it("rechecks the current SSA legal inventory through qualification and final release", () => {
    type ReturnInventory = NonNullable<ReturnType<IrmaaOriginals["returns"]>>;
    const { input } = first;
    const pin = first.document.irmaaPins.find(p => p.query.part === "part_d")!;
    let edit: (inventory: ReturnInventory) => ReturnInventory | undefined = inv => inv;
    let reads = 0;
    book.controls.nativeLegal = (q, registered) => q.coverageId === pin.query.coverageId &&
      q.knownAt === observation.dataCutoff ? { ...registered, returns: (...args) => {
        reads++;
        const inv = registered.returns(...args);
        return inv && edit(inv);
      } } : registered;
    const { descriptor, verify } = prepare(input, observation);
    const forged = (inv: ReturnInventory) => ({ ...inv, originals: counterfeitArray(inv.originals) });
    for (const at of [1, 2]) {
      reads = 0;
      edit = inv => reads === at ? forged(inv) : inv;
      reject(() => qualify(descriptor, observation));
      expect(reads).toBe(at);
    }
    let accesses = 0;
    for (const replace of [
      forged,
      (inv: ReturnInventory) => ({ ...inv, originals: inv.originals.map(doc => ({ ...doc, value: {
        ...doc.value, income: { ...doc.value.income, magi: doc.value.income.magi.plus(money("0.01")) },
      } })) }),
      (inv: ReturnInventory) => Object.defineProperty({ ...inv }, "originals", {
        get: () => { accesses++; return inv.originals; },
      }),
      () => undefined,
    ]) {
      const before = reads;
      edit = replace;
      expect(verify).toThrow("IRMAA original inventory changed after reconciliation");
      expect(reads).toBe(before + 1);
    }
    expect(accesses).toBe(0);
    edit = inv => inv;
    expect(verify).not.toThrow();
  });

  it("supports inverse routes and another named payer, with deterministic native event order", () => {
    const prepared = prepare(inverse.input);
    expect(prepared.plan.ssa.map(row => row.conditionalDeduction)).toEqual([money("120"), money("80")]);
    expect(prepared.plan.bank.find(row => row.personId === person())).toMatchObject({
      payerId: person(1), bankAccountId: bank(1), amount: money("80"),
    });
    const address = inverse.input.bank.find(row => row.source.beneficiary === person())!;
    const original = book.expectedExpenses.get(address.source.original.sourceId)!.original;
    expect(prepared.descriptor.bank.find(row => row.claimId === address.claimId)).toMatchObject({
      personId: person(), payerId: person(1), bankAccountId: bank(1), physicalClaimId: original.claimId,
    });
    const reconstructed = qualify(cold(prepared.descriptor), observation);
    expect(reconstructed.descriptor).toEqual(prepared.descriptor);
    expect(reconstructed.plan).toEqual(prepared.plan);
    const reversed = prepare({ ...inverse.input, ssa: [...inverse.input.ssa].reverse(), bank: [...inverse.input.bank].reverse() });
    expect(reversed.descriptor).toEqual(prepared.descriptor);
    expect(reversed.plan).toEqual(prepared.plan);
    expect(prepare(nonIrmaa.input).plan.bank).toMatchObject([{ amount: money("10"), eventAt: "2026-06-15T00:00:00.000Z" }]);
    reject(() => prepare(contention.input));
  });

  it("requires canonical roster and BANK identities even without any physical event addresses", () => {
    const excluded = prepare(noEvents.input);
    expect(excluded.descriptor).toMatchObject({ ssa: [], bank: [] });
    expect(excluded.plan.excluded).toHaveLength(6);
    expect(excluded.plan.excluded.every(row => row.personId === person())).toBe(true);
    const zeroBank = prepare(zeroBankNoAward.input);
    expect(zeroBank.descriptor).toMatchObject({ ssa: [], bank: [] });
    expect(zeroBank.plan.zero).toMatchObject([{ personId: person(), route: { kind: "BANK", accountId: bank() } }]);
    expect(qualify(cold(zeroBank.descriptor)).plan).toEqual(zeroBank.plan);
    for (const { input, meter } of invalidCoverage) {
      expect(input).toMatchObject({ ssa: [], bank: [] });
      const { inventory } = qualifyMedicareRouteOriginal(input.reference);
      expect(inventory.ssaInstallments).toEqual([]);
      expect(inventory.obligations.every(row => row.zero)).toBe(true);
      reject(() => prepare(input));
      expect(Object.values(meter).every(item => item.reads === 0)).toBe(true);
    }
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

  it.each([
    { label: "B/D", month: first, foreign: nonIrmaa },
    { label: "non-B/D", month: nonIrmaa, foreign: first },
  ])("checks $label writer lineage on a fresh preparation", ({ month, foreign }) => {
    const { input } = month, address = input.bank[0]!;
    const authored = book.expectedExpenses.get(address.source.original.sourceId)!;
    const traces = authored.original.recognition.traceRefs!;
    const trace = (id: string) => calculationTraceRef(calculationTraceId(id));
    const editBoth = (change: (refs: readonly CalculationTraceRef[]) => readonly CalculationTraceRef[]) => {
      book.controls.expense = doc => {
        if (doc.original.expenseId !== address.expenseId) return doc;
        const { original } = doc;
        const traceRefs = change(original.recognition.traceRefs!);
        const rewrite = (journal: typeof original.recognition) => ({
          ...journal, traceRefs, legs: journal.legs.map(leg => ({ ...leg, traceRefs })),
        });
        return { ...doc, original: { ...original, recognition: rewrite(original.recognition),
          settlement: rewrite(original.settlement) } };
      };
    };
    expect(prepare(input).descriptor.bank).toHaveLength(1);
    for (const missing of traces) {
      editBoth(refs => refs.filter(ref => ref.traceId !== missing.traceId));
      expect(() => prepare(input), missing.traceId).toThrow(/exact BANK writer and VS2 expense trace identities/);
    }
    const foreignAddress = foreign.input.bank[0]!;
    const foreignTraces = [
      `d2:medicare-bank-binding:${shaZero}`, `d2:medicare-bank-key:${foreignAddress.claimId}`,
      `vs2:expense:${foreignAddress.expenseId}:base`,
    ];
    for (const foreignId of foreignTraces) {
      editBoth(refs => freezeTraceRefs([...refs, trace(foreignId)])!);
      expect(() => prepare(input), foreignId).toThrow(/exact BANK writer and VS2 expense trace identities/);
    }
    editBoth(refs => freezeTraceRefs([...refs.filter(ref => !ref.traceId.startsWith("d2:medicare-bank-binding:")),
      trace(foreignTraces[0]!)])!);
    expect(() => prepare(input)).toThrow(/exact BANK writer and VS2 expense trace identities/);
    editBoth(refs => [...refs, refs[0]!]);
    expect(() => prepare(input)).toThrow(/normalized calculation lineage/);
    editBoth(refs => refs.map(ref => ({ ...ref, ruleIds: [] })));
    expect(() => prepare(input)).toThrow(/normalized calculation lineage/);
    book.controls.expense = doc => ({ ...doc, original: { ...doc.original,
      recognition: { ...doc.original.recognition, legs: doc.original.recognition.legs.map((leg, index) =>
        index === 0 ? { ...leg, traceRefs: traces.slice(1) } : leg) } } });
    expect(() => prepare(input)).toThrow(/normalized calculation lineage/);
    editBoth(refs => freezeTraceRefs([...refs, trace("vs2:event:independently-authored")])!);
    expect(prepare(input).descriptor.bank).toHaveLength(1);
  });

  it.each([
    { label: "B/D", month: standaloneIrmaa, amounts: new Map([["part_b", "103.58"], ["part_d", "132.43"]]), endingCash: "763.99" },
    { label: "non-B/D", month: standalonePartA, amounts: new Map([["part_a", "10.17"]]), endingCash: "989.83" },
  ])("matches independently published $label journals in the existing standalone BANK writer",
    ({ month, amounts, endingCash }) => {
      const { input, document } = month;
      const { runId, scenarioId, reference: { query } } = input;
      const { state, kernel, context } = nativeIrmaaFixture(1, "1000");
      const runContext = createRunContext({ ...context, runId, scenarioId, asOf: query.asOf, dataCutoff: query.dataCutoff });
      const before = canonicalSerialize(state);
      const prepared = prepare(input);
      expect(prepared.plan.ssa).toEqual([]);
      expect(prepared.plan).toMatchObject({ committed: false, postable: false });
      expect(canonicalSerialize(state)).toBe(before);
      const published = input.bank.map(address => ({
        ...book.expectedExpenses.get(address.source.original.sourceId)!, source: address.source,
      }));
      const writerInput: MedicareBankInput = { kernel, request: document.request, representations: [],
        asOf: civilDate(query.asOf.slice(0, 10)),
        confirmed: published.map(({ confirmation, source }) => ({ ...confirmation, householdExpenseSource: source })),
        ...(document.irmaaPins.length > 0 ? { version: "medicare-bank/v2", irmaaPins: document.irmaaPins } : {}),
      };
      month.reset();
      const attached = attachMedicareBank(writerInput);
      expect(attached.diagnostics).toEqual([]);
      const result = runHouseholdKernel({ kernel: attached.kernel, runContext, resultTier: "detail" });
      expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
      expect(result.state.accounts[bank()]!.cash).toEqual(money(endingCash));
      expect(result.state.ssaMedicarePayments).toBeUndefined();
      expect(month.meter.expense.reads).toBeGreaterThan(published.length);
      const proofs = Object.values(result.state.d2PostedTransactions ?? {});
      expect(proofs).toHaveLength(published.length);
      for (const { original, confirmation, source } of published) {
        const amount = money(amounts.get(confirmation.obligation.part)!);
        const proof = proofs.find(entry => entry.transaction.id === original.settlement.id)!;
        const transactions = result.periods[0]!.transactions;
        expect(transactions.find(tx => tx.id === original.recognition.id)).toEqual(original.recognition);
        expect(transactions.find(tx => tx.id === original.settlement.id)).toEqual(original.settlement);
        expect(proof.transaction).toEqual(original.settlement);
        expect(proof.transaction.legs.every(leg => leg.amount.equals(amount))).toBe(true);
        expect(result.state.identities.generatedOccurrenceKeys).toContain(original.occurrenceId);
        expect(result.state.obligations[claimId(original.claimId)]).toMatchObject({
          originalAmount: amount, settlementIds: [original.context.eventId],
        });
        expect(proof.registration).toMatchObject({ kind: "household_domain", operationId: original.context.eventId,
          bankAccountId: bank(), personId: person(), evidence: { version: "household-domain-posting/v2",
            paidExpenseBinding: householdPaidExpenseBinding(original), originals: [{ beneficiary: person(), original: source.original }] } });
      }
      expect(canonicalSerialize(state)).toBe(before);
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
      book.controls.nativeLegal = (q, registered) => q.coverageId === query.coverageId ? legal : registered;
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
