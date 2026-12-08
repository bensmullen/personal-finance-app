import { afterEach, describe, expect, it } from "vitest";
import { assertBalanced } from "../../../../src/accounting/index.js";
import { domainId, idempotencyKey } from "../../../../src/identity/index.js";
import { claimId, settlementId } from "../../../../src/semantics/identity.js";
import {
  applyAccountingTransactionAtomically, applySsaMedicarePaymentAtomically, assertMedicareRouteHistoryFrontier,
  authoritativeCheckpointDelta, createAuthoritativeState, createIndexedExecutionState, isAuthoritativeCheckpointSnapshot,
  isNativeSsaMedicareOriginalInput, medicareRouteDueCommitmentKey, medicareRouteMonthCommitmentKey,
  observeAuthoritativeSourceHistory, requalifyD2SettlementReceiptHistory, restoreAuthoritativeCheckpointDelta,
  stageMixedSsaMedicarePayment, type AuthoritativeState, type MedicareRouteDueRecord,
} from "../../../../src/state/index.js";
import { attachMedicareBank } from "../../../../src/simulation/d2/integration/medicareBank/index.js";
import { prepareMedicareRouteMonthDescriptor as prepare, type MedicareRouteMonthDescriptor } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { attachSsaMedicare } from "../../../../src/simulation/d2/integration/ssaMedicare/index.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { compileHouseholdKernel } from "../../../../src/simulation/r3/compiledHousehold.js";
import { createPortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { canonicalSerialize, createRunContext } from "../../../../src/simulation/run.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, type Money } from "../../../../src/values/index.js";
import { nativeIrmaaFixture } from "../medicareBank/irmaaScenario.js";
import { bank, household, person, uuid } from "../medicareBank/scenario.js";
import { nativeMonthBook } from "./nativeMonthScenario.js";
import { observation } from "./scenario.js";

const book = nativeMonthBook();
const mixed = book.author();
const inverse = book.author("2026-06", [{ ssaParts: ["part_d"] }]);
const both = book.author("2026-06", [{ elected: ["part_a", "part_b", "part_d"], ssaParts: ["part_b", "part_d"],
  base: { part_a: "10.17", part_b: "60", part_d: "90" } }]);
const bankOnly = book.author("2026-06", [{ ssaParts: [] }]);
const exhausted = book.author("2026-06", [{ gross: "80" }]);
const zero = book.author("2026-06", [{ base: { part_b: "0", part_d: "90" }, surcharge: { b: "0", d: "30" } }]);
const noElection = book.author("2026-06", [{ elected: [] }]);
const legacy = book.author("2026-05", [{ ssaParts: ["part_b", "part_d"] }]);
const months = Array.from({ length: 24 }, (_, n) => book.author(
  `${2026 + Math.floor(n / 12)}-${String(n % 12 + 1).padStart(2, "0")}`));
book.install();

const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const equal = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
const delta = (after: AuthoritativeState, before: AuthoritativeState) => authoritativeCheckpointDelta(after, before, equal);
const credit = bank(4);
const creditAccount = { id: credit, ownerId: household, kind: "checking" as const, cash: money("17.39") };
const opening = () => createAuthoritativeState({ accounts: {
  [credit]: creditAccount, [bank()]: { id: bank(), ownerId: household, kind: "checking", cash: money("500") },
} });
const context = (d: MedicareRouteMonthDescriptor) => {
  const { asOf, dataCutoff } = d.reference.query;
  const { eventAt, eventId, paymentClaimId } = d.ssa[0]!;
  return { runId: d.runId, scenarioId: d.scenarioId, asOf, dataCutoff, eventAt, eventId, paymentClaimId };
};
const stage = (state: AuthoritativeState, d: MedicareRouteMonthDescriptor) => stageMixedSsaMedicarePayment(state, d, context(d));
const amount = (actual: Money, expected: string) => expect(actual.equals(money(expected))).toBe(true);
const receiptOf = (state: AuthoritativeState) => Object.values(state.ssaMedicarePayments ?? {})[0]!;
const shaZero = `sha256:${"0".repeat(64)}`;

afterEach(() => {
  for (const key of Object.keys(book.controls) as (keyof typeof book.controls)[]) delete book.controls[key];
  for (const month of [mixed, inverse, both, bankOnly, exhausted, zero, noElection, legacy, ...months]) {
    delete month.publishers.controls.route;
    month.reset();
  }
});

describe("isolated mixed Medicare SSA writer", () => {
  it.each([
    [mixed, [["part_b", "80"]], "1500", "80", "1420", "1437.39", 1, 0],
    [inverse, [["part_d", "120"]], "1500", "120", "1380", "1397.39", 1, 0],
    [both, [["part_b", "80"], ["part_d", "120"]], "1500", "200", "1300", "1317.39", 1, 0],
    [bankOnly, [], "1500", "0", "1500", "1517.39", 2, 0],
    [exhausted, [["part_b", "80"]], "80", "80", "0", "17.39", 1, 0],
    [zero, [], "1500", "0", "1500", "1517.39", 1, 1],
    [noElection, [], "1500", "0", "1500", "1517.39", 0, 0],
  ] as const)("posts exact SSA economics and only SSA coverage (%#)", (month, deductions, gross, withheld, net, closing, bankCount, zeroCount) => {
    const { descriptor, plan } = prepare(month.input);
    const before = opening(), bytes = canonicalSerialize(before);
    const after = stage(before, descriptor), p = receiptOf(after), c = context(descriptor);
    const tx = p.transaction, proof = after.d2PostedTransactions?.[tx.id];
    const partClaims = deductions.map(([part]) => claimId(JSON.stringify(["medicare", household, person(), part, "2026-06-01"])));
    expect(isAuthoritativeCheckpointSnapshot(after)).toBe(true);
    expect(Object.isFrozen(after)).toBe(true);
    expect(Reflect.set(after.accounts, credit, creditAccount)).toBe(false);
    expect(p.version).toBe("ssa-medicare-payment/v4");
    expect(p.sourceInputs).toStrictEqual({ mode: "ssa-medicare-route-originals/v1", monthKey: descriptor.monthKey,
      monthDigest: descriptor.digest, paymentClaimId: c.paymentClaimId });
    expect(isNativeSsaMedicareOriginalInput(p.sourceInputs)).toBe(false);
    expect(p.id).toBe(JSON.stringify([household, person(), c.paymentClaimId]));
    expect(p.payable.paymentId).toBe(c.paymentClaimId);
    expect(p.rightSettlementId).toBe(settlementId(`ssa-settlement:${c.paymentClaimId}`));
    expect(p.requests.map(request => request.claim.id).sort()).toEqual(partClaims);
    expect(after.obligations[p.right.id]!.settlementIds).toEqual([p.rightSettlementId]);
    amount(p.right.originalAmount, gross);
    amount(after.obligations[p.right.id]!.outstandingAmount, "0");
    amount(p.payable.grossPayable, gross);
    amount(p.bankCashBefore, "17.39");
    amount(p.netBank, net);
    amount(after.accounts[credit]!.cash, closing);
    amount(after.accounts[bank()]!.cash, "500");
    expect(tx.id).toBe(c.eventId);
    expect(tx.date).toBe(c.eventAt);
    expect(tx.type).toBe("ssa_medicare_same_event");
    assertBalanced(tx);
    const legs = [
      ...(net === "0" ? [] : [{ type: "cash", posting: "debit", accountId: credit, cashFlowClass: "operating", amount: money(net) }]),
      ...(withheld === "0" ? [] : [{ type: "expense", posting: "debit", amount: money(withheld) }]),
      { type: "income", posting: "credit", amount: money(gross) },
    ];
    expect(canonicalSerialize(tx.legs)).toBe(canonicalSerialize(legs));
    expect(proof).toMatchObject({ writer: "applyAccountingTransactionAtomically/v1",
      registration: { kind: "ssa_medicare_payment", role: "original", operationId: c.eventId, paymentKey: p.id, bankAccountId: credit } });
    expect(equal(proof?.transaction, tx)).toBe(true);
    expect(after.identities.postedTransactionIds).toEqual([tx.id]);
    expect(after.identities.externalIdempotencyKeys).toContain(idempotencyKey("ssa-medicare:payment", c.paymentClaimId));
    expect(after.identities.generatedOccurrenceKeys).toEqual([]);
    expect(after.d2SettlementReceipts).toBeUndefined();
    expect(Object.keys(after.obligations).sort()).toEqual([p.right.id, ...partClaims].sort());
    for (const [index, [part, expectedAmount]] of deductions.entries()) {
      const claim = after.obligations[partClaims[index]!]!;
      const request = p.requests.find(item => item.claim.id === claim.id)!;
      amount(claim.originalAmount, expectedAmount);
      amount(claim.outstandingAmount, "0");
      expect(claim.settlementIds).toEqual([request.draft.id]);
      for (const namespace of ["receipt", "authorization", "premium"] as const) {
        const { terms } = request;
        const id = { receipt: terms.receiptId, authorization: terms.authorizationId, premium: terms.premium.evidenceId }[namespace];
        expect(after.identities.externalIdempotencyKeys).toContain(idempotencyKey(`ssa-medicare:${namespace}`, id));
      }
      expect(after.identities.externalIdempotencyKeys).toContain(idempotencyKey("ssa-medicare:part-month",
        JSON.stringify([household, person(), part, "2026-06-01"])));
    }
    expect(Object.keys(after.medicareRouteDueCoverage!)).toEqual([c.paymentClaimId]);
    expect(after.medicareRouteDueCoverage?.[c.paymentClaimId]).toStrictEqual({
      version: "medicare-route-due/v1", kind: "ssa", eventAt: c.eventAt, monthKey: descriptor.monthKey,
      paymentClaimId: c.paymentClaimId, paymentKey: p.id, transactionId: tx.id, positivePartClaimIds: partClaims,
    });
    expect(plan.bank).toHaveLength(bankCount);
    expect(plan.zero).toHaveLength(zeroCount);
    expect(() => assertMedicareRouteHistoryFrontier(after, before, [descriptor], { ...c,
      simulationStart: at("2026-06-01"), committedThrough: at("2026-07-01") })).toThrow(/Missing independently sourced due coverage/);
    expect(canonicalSerialize(before)).toBe(bytes);
  });

  it("rejects foreign coordinates, payment, descriptor and BANK ownership before release", () => {
    const { descriptor } = prepare(mixed.input);
    const before = opening(), bytes = canonicalSerialize(before), c = context(descriptor);
    const changes = [
      { runId: domainId("run", uuid(2)) }, { scenarioId: domainId("scenario", uuid(2)) },
      { asOf: observation.asOf }, { dataCutoff: observation.dataCutoff },
      { eventId: "foreign-event" }, { eventAt: at("2026-06-16") }, { paymentClaimId: "foreign-payment" },
    ];
    for (const change of changes) expect(() => stageMixedSsaMedicarePayment(before, descriptor, { ...c, ...change })).toThrow();
    expect(() => stage(before, { ...descriptor, digest: shaZero })).toThrow();
    for (const account of [{ ...creditAccount, ownerId: person() }, { ...creditAccount, kind: "savings" as const }]) {
      const wrongBank = createAuthoritativeState({ accounts: { [credit]: account } });
      expect(() => stage(wrongBank, descriptor)).toThrow(/qualified owned BANK/);
    }
    const after = stage(before, descriptor);
    expect(() => stage(after, descriptor)).toThrow(/already has due coverage/);
    expect(() => applySsaMedicarePaymentAtomically(before, receiptOf(after), c)).toThrow(/isolated Medicare archive writer/);
    expect(canonicalSerialize(before)).toBe(bytes);
  });

  it("refuses withdrawn or changed sources at entry, final release, cold import, restore and outward observation", () => {
    const { descriptor } = prepare(mixed.input);
    const before = opening(), bytes = canonicalSerialize(before);
    const first = stage(before, descriptor);
    mixed.reset();
    stage(before, descriptor);
    const finalRead = mixed.publishers.meter.route.reads;
    expect(finalRead).toBeGreaterThan(2);
    mixed.reset();
    book.controls.ssa = () => undefined;
    expect(() => stage(before, descriptor)).toThrow();
    delete book.controls.ssa;
    mixed.reset();
    mixed.publishers.controls.route = (original, count) => count < finalRead ? original : undefined;
    expect(() => stage(before, descriptor)).toThrow();
    expect(mixed.publishers.meter.route.reads).toBe(finalRead);
    delete mixed.publishers.controls.route;
    const change = delta(first, before), snapshotBytes = canonicalSerialize(first);
    const cold = coldDraft(first);
    expect(equal(createAuthoritativeState(cold), first)).toBe(true);
    expect(equal(restoreAuthoritativeCheckpointDelta(before, change), first)).toBe(true);
    expect(equal(restoreAuthoritativeCheckpointDelta(cold, delta(cold, cold)), first)).toBe(true);
    observeAuthoritativeSourceHistory(first, observation);
    book.controls.medicare = inv => ({ ...inv, originals: inv.originals.map(doc => ({ ...doc, issuer: "changed-CMS" })) });
    expect(() => createAuthoritativeState(cold)).toThrow();
    expect(() => restoreAuthoritativeCheckpointDelta(before, change)).toThrow();
    expect(() => restoreAuthoritativeCheckpointDelta(cold, delta(cold, cold))).toThrow();
    expect(() => observeAuthoritativeSourceHistory(first, observation)).toThrow();
    expect(() => requalifyD2SettlementReceiptHistory(first, observation)).toThrow();
    expect(canonicalSerialize(first)).toBe(snapshotBytes);
    expect(canonicalSerialize(before)).toBe(bytes);
  });

  it("rejects missing or forged cold receipt, source binding, due row, descriptor and posting proof", () => {
    const { descriptor } = prepare(mixed.input);
    const before = opening(), after = stage(before, descriptor), cold = coldDraft(after);
    const p = receiptOf(after), tx = p.transaction.id, key = p.payable.paymentId;
    const ref = p.sourceInputs as Record<string, unknown>;
    const change = delta(after, before);
    const set = (field: string, entries: Record<string, unknown>) => ({
      ...change, records: { ...change.records, [field]: { ...change.records[field]!, set: entries } },
    });
    const row = after.medicareRouteDueCoverage![key]!;
    const proof = after.d2PostedTransactions![tx]!;
    for (const [field, entry, replacement] of [
      ["ssaMedicarePayments", p.id, undefined],
      ["ssaMedicarePayments", p.id, { ...p, version: "ssa-medicare-payment/v3" }],
      ["ssaMedicarePayments", p.id, { ...p, bankCashBefore: money("17.38") }],
      ["ssaMedicarePayments", p.id, { ...p, sourceInputs: { ...ref, monthDigest: shaZero } }],
      ["ssaMedicarePayments", p.id, { ...p, sourceInputs: { ...ref, paymentClaimId: "foreign" } }],
      ["medicareRouteDueCoverage", key, undefined],
      ["medicareRouteDueCoverage", key, { ...row, positivePartClaimIds: [] }],
      ["medicareRouteMonths", descriptor.monthKey, undefined],
      ["medicareRouteMonths", descriptor.monthKey, { ...descriptor, digest: shaZero }],
      ["d2PostedTransactions", tx, undefined],
      ["d2PostedTransactions", tx, { ...proof, registration: { ...proof.registration, operationId: "foreign" } }],
    ] as const) {
      const entries = replacement === undefined ? {} : { [entry]: replacement };
      expect(() => createAuthoritativeState({ ...cold, [field]: entries }), field).toThrow();
      expect(() => restoreAuthoritativeCheckpointDelta(before, set(field, entries)), field).toThrow();
    }
    const forgedMonth = { ...descriptor, digest: shaZero };
    expect(() => createAuthoritativeState({
      ...cold, medicareRouteMonths: { [descriptor.monthKey]: forgedMonth },
      ssaMedicarePayments: { [p.id]: { ...p, sourceInputs: { ...ref, monthDigest: shaZero } } },
      identities: { ...cold.identities, externalIdempotencyKeys: cold.identities.externalIdempotencyKeys
        .map(id => id === medicareRouteMonthCommitmentKey(descriptor.monthKey, descriptor)
          ? medicareRouteMonthCommitmentKey(descriptor.monthKey, forgedMonth) : id) },
    })).toThrow();
  });

  it("refuses SSA staging over independently posted opposing BANK Parts", () => {
    const { input, document } = bankOnly;
    const { kernel, context: base } = nativeIrmaaFixture(1, "500");
    const { asOf, dataCutoff } = input.reference.query;
    const runContext = createRunContext({ ...base, runId: input.runId, scenarioId: input.scenarioId, asOf, dataCutoff });
    const attached = attachMedicareBank({ kernel, request: document.request, asOf: civilDate(asOf.slice(0, 10)),
      representations: [], version: "medicare-bank/v2", irmaaPins: document.irmaaPins,
      confirmed: input.bank.map(({ source }) => ({ ...book.expectedExpenses.get(source.original.sourceId)!.confirmation,
        householdExpenseSource: source })) });
    expect(attached.diagnostics).toEqual([]);
    const result = runHouseholdKernel({ kernel: attached.kernel, runContext, resultTier: "detail" });
    expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
    amount(result.state.accounts[bank()]!.cash, "300");
    const before = createAuthoritativeState({ ...result.state, accounts: { ...result.state.accounts, [credit]: creditAccount } });
    const bytes = canonicalSerialize(before);
    const { descriptor } = prepare(mixed.input);
    expect(() => stage(before, descriptor)).toThrow(/Actual Medicare event lacks canonical due coverage/);
    expect(canonicalSerialize(before)).toBe(bytes);
  });

  it("extends a cold legacy v3 archive and keeps execution and portable replay guards active", () => {
    const { descriptor: priorDescriptor } = prepare(legacy.input);
    const { kernel, context: base, state } = nativeIrmaaFixture(1, "500", 1, "2026-05");
    const runContext = createRunContext({ ...base, ...context(priorDescriptor) });
    const reconciledOpeningState = createAuthoritativeState({ ...state, accounts: { ...state.accounts, [credit]: creditAccount } });
    const overlaid = applyHouseholdExecutionOverlay(kernel, { reconciledOpeningState });
    const { ssaPublisherId, medicarePublisherId, personId, bankAccountId, eventAt, eventId, paymentClaimId } = priorDescriptor.ssa[0]!;
    const result = runHouseholdKernel({ runContext, resultTier: "detail", kernel: attachSsaMedicare(overlaid, {
      householdId: household, personId, payments: [], nativePayments: [{ ssaPublisherId, medicarePublisherId, personId, bankAccountId, eventAt, eventId }],
    }) });
    expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
    const priorPayment = receiptOf(result.state);
    expect(priorPayment.version).toBe("ssa-medicare-payment/v3");
    expect(isNativeSsaMedicareOriginalInput(priorPayment.sourceInputs)).toBe(true);
    amount(priorPayment.netBank, "1300");
    const row: MedicareRouteDueRecord = { version: "medicare-route-due/v1", kind: "ssa", monthKey: priorDescriptor.monthKey,
      eventAt, paymentClaimId: claimId(paymentClaimId), paymentKey: priorPayment.id, transactionId: priorPayment.transaction.id,
      positivePartClaimIds: priorPayment.requests.map(request => request.claim.id).sort() };
    const prior = coldDraft(result.state);
    const draft = { ...prior, medicareRouteMonths: { [priorDescriptor.monthKey]: priorDescriptor },
      medicareRouteDueCoverage: { [paymentClaimId]: row }, identities: { ...prior.identities,
        externalIdempotencyKeys: [...prior.identities.externalIdempotencyKeys,
          medicareRouteMonthCommitmentKey(priorDescriptor.monthKey, priorDescriptor),
          medicareRouteDueCommitmentKey(paymentClaimId, row)].sort() } };
    const { descriptor } = prepare(mixed.input);
    const after = stage(draft, descriptor);
    expect(equal(after.ssaMedicarePayments?.[priorPayment.id], priorPayment)).toBe(true);
    expect(equal(restoreAuthoritativeCheckpointDelta(draft, delta(after, draft)), after)).toBe(true);
    observeAuthoritativeSourceHistory(after, observation);
    expect(() => createIndexedExecutionState(after)).toThrow(/future execution mode/);
    expect(() => applyHouseholdExecutionOverlay(kernel, { reconciledOpeningState: after })).toThrow();
    expect(() => compileHouseholdKernel({ ...kernel.executable, reconciledOpeningState: after }, base.simulationStart)).toThrow();
    expect(() => applyAccountingTransactionAtomically(after, priorPayment.transaction)).toThrow(/future execution mode/);
    expect(() => applySsaMedicarePaymentAtomically(after, priorPayment)).toThrow(/future execution mode/);
    const standalone = runHouseholdKernel({ kernel, runContext });
    expect(createPortableHouseholdReplayArtifact(standalone, true)).toBeDefined();
    expect(() => createPortableHouseholdReplayArtifact({ ...standalone, state: after }, true)).toThrow();
  });

  it("preserves disjoint indexed ancestry with bounded reads and fixed-size appends at 1, 12 and 24 months", () => {
    let prior = opening(), bytes = 0, records = 0;
    const samples: { bytes: number; records: number }[] = [];
    const readCounts: number[] = [];
    for (const [i, month] of months.entries()) {
      const { descriptor } = prepare(month.input);
      month.reset();
      const previous = months.slice(0, i);
      const oldReads = previous.map(m => m.publishers.meter.route.reads);
      const after = stage(prior, descriptor);
      readCounts.push(month.publishers.meter.route.reads);
      expect(previous.map(m => m.publishers.meter.route.reads)).toEqual(oldReads);
      for (const field of ["medicareRouteMonths", "medicareRouteDueCoverage", "ssaMedicarePayments", "d2PostedTransactions"] as const) {
        for (const [key, value] of Object.entries(prior[field] ?? {}))
          expect(Object.getOwnPropertyDescriptor(after[field]!, key)?.value).toBe(value);
      }
      const append = delta(after, prior);
      for (const field of ["medicareRouteMonths", "medicareRouteDueCoverage", "ssaMedicarePayments", "d2PostedTransactions"]) {
        expect(Object.keys(append.records[field]!.set)).toHaveLength(1);
        records += Object.keys(append.records[field]!.set).length;
      }
      bytes += Buffer.byteLength(canonicalSerialize(append));
      prior = after;
      if ([1, 12, 24].includes(i + 1)) samples.push({ bytes, records });
    }
    expect(samples.map(sample => sample.records)).toEqual([4, 48, 96]);
    expect(samples[2]!.bytes / samples[1]!.bytes).toBeLessThanOrEqual(2.1);
    expect(new Set(readCounts).size).toBe(1);
    expect(readCounts[0]).toBeGreaterThan(0);
    expect(readCounts[0]).toBeLessThanOrEqual(12);
    for (const month of months) month.reset();
    observeAuthoritativeSourceHistory(prior, observation);
    const released = months.map(month => month.publishers.meter.route.reads);
    expect(new Set(released).size).toBe(1);
    expect(released[0]).toBeGreaterThan(0);
    expect(released[0]).toBeLessThanOrEqual(12);
  });
});

function coldDraft(state: AuthoritativeState): AuthoritativeState {
  return { ...state, accounts: { ...state.accounts }, obligations: { ...state.obligations },
    ssaMedicarePayments: { ...state.ssaMedicarePayments }, d2PostedTransactions: { ...state.d2PostedTransactions },
    medicareRouteMonths: { ...state.medicareRouteMonths }, medicareRouteDueCoverage: { ...state.medicareRouteDueCoverage },
    identities: {
      postedTransactionIds: [...state.identities.postedTransactionIds], recognitionIds: [...state.identities.recognitionIds],
      settlementIds: [...state.identities.settlementIds], generatedOccurrenceKeys: [...state.identities.generatedOccurrenceKeys],
      externalIdempotencyKeys: [...state.identities.externalIdempotencyKeys],
    } };
}
