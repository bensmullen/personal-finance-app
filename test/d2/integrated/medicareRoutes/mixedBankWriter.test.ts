import * as expensePort from "../../../../src/simulation/d2/integration/householdBank/expenses.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountingTransactionId, assertBalanced } from "../../../../src/accounting/index.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../src/funding/index.js";
import * as funding from "../../../../src/funding/index.js";
import { domainId, generatedOccurrenceKey, idempotencyKey } from "../../../../src/identity/index.js";
import { sha256 } from "../../../../src/rules/tax/t1b/contentIdentity.js";
import { claimId, recognitionId, settlementId } from "../../../../src/semantics/identity.js";
import {
  applyAccountingTransactionAtomically, applyHouseholdDomainTransactionAtomically, assertMedicareRouteHistoryFrontier, authoritativeCheckpointDelta,
  createAuthoritativeState, createIndexedExecutionState, householdPaidExpenseBinding, isAuthoritativeCheckpointSnapshot,
  medicareRouteDueCommitmentKey, medicareRouteMonthCommitmentKey, observeAuthoritativeSourceHistory, postRecurringExpense,
  requalifyD2SettlementReceiptHistory, restoreAuthoritativeCheckpointDelta, stageMixedBankMedicarePayment,
  stageMixedSsaMedicarePayment, type AuthoritativeCheckpointDelta, type AuthoritativeState, type MedicareRouteDueRecord,
} from "../../../../src/state/index.js";
import { attachMedicareBank } from "../../../../src/simulation/d2/integration/medicareBank/index.js";
import { prepareMedicareRouteMonthDescriptor as prepare,
  type MedicareRouteMonthDescriptor } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { attachSsaMedicare } from "../../../../src/simulation/d2/integration/ssaMedicare/index.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { createPortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { SummaryOperationSink } from "../../../../src/simulation/r3/summarySink.js";
import { canonicalSerialize, createRunContext } from "../../../../src/simulation/run.js";
import { executePreparedVerticalSlice2Occurrence, prepareVerticalSlice2Period, type VerticalSlice2Input } from "../../../../src/simulation/verticalSlice2.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { Currency, money, USD, type Money } from "../../../../src/values/index.js";
import { nativeIrmaaFixture } from "../medicareBank/irmaaScenario.js";
import { bank, household, parts, payable, person, uuid } from "../medicareBank/scenario.js";
import { nativeMonthBook } from "./nativeMonthScenario.js";
import { observation } from "./scenario.js";

const book = nativeMonthBook();
const mixed = book.author();
const both = book.author("2026-06", [{ ssaParts: [] }]);
const partB = book.author("2026-06", [{ elected: ["part_b"], ssaParts: [] }]);
const partD = book.author("2026-06", [{ elected: ["part_d"], ssaParts: [] }]);
const partA = book.author("2026-06", [{ elected: ["part_a"], ssaParts: [], base: { part_a: "10.17" }, bankPayer: 1 },
  { elected: [], award: false }]);
const opposing = book.author("2026-06", [{ ssaParts: ["part_b", "part_d"] }]);
const zero = book.author("2026-06", [{ ssaParts: [], base: { part_b: "0", part_d: "90" }, surcharge: { b: "0", d: "30" } }]);
const months = [mixed, ...Array.from({ length: 24 }, (_, n) => n).filter(n => n !== 5).map(n => book.author(
  `${2026 + Math.floor(n / 12)}-${String(n % 12 + 1).padStart(2, "0")}`))];
book.install(replacement =>
      vi.spyOn(expensePort, "registerHouseholdExpenseOriginalProvider").mockImplementation(replacement));

type Month = typeof mixed;
type Part = typeof parts[number];
type BankDue = Extract<MedicareRouteDueRecord, { kind: "bank_paid" | "bank_unfunded" }>;
const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const equal = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
const delta = (after: AuthoritativeState, before: AuthoritativeState) => authoritativeCheckpointDelta(after, before, equal);
const amount = (actual: Money, expected: string) => expect(actual.equals(money(expected))).toBe(true);
const partOf = (part: Part) => claimId(JSON.stringify(["medicare", household, person(), part, "2026-06-01"]));
const keys = (record: object | undefined) => Object.keys(record ?? {}).sort();
const cashAccount = (n: number, cash: string) => ({ id: bank(n), ownerId: household, kind: "checking" as const, cash: money(cash) });
const opening = (cash = "500", payer = 0) => createAuthoritativeState({
  accounts: { [bank(0)]: cashAccount(0, payer === 0 ? cash : "50000"), [bank(1)]: cashAccount(1, payer === 1 ? cash : "50000"),
    [bank(4)]: cashAccount(4, "17.39") },
  liabilities: Object.fromEntries(parts.map(part => [payable(part), { id: payable(part), balance: money("0") }])),
});
const coordinates = (d: Pick<MedicareRouteMonthDescriptor, "runId" | "scenarioId" | "reference">) => ({
  runId: d.runId, scenarioId: d.scenarioId, asOf: d.reference.query.asOf, dataCutoff: d.reference.query.dataCutoff,
});
function bankEvent(d: MedicareRouteMonthDescriptor, part = d.bank[0]!.claimId) {
  const { claimId, eventId, eventAt } = d.bank.find(entry => entry.claimId === part)!;
  return { ...coordinates(d), claimId, eventId, eventAt };
}
const stage = (s: AuthoritativeState, d: MedicareRouteMonthDescriptor, part?: string) =>
  stageMixedBankMedicarePayment(s, d, bankEvent(d, part));
const stageSsa = (s: AuthoritativeState, d: MedicareRouteMonthDescriptor) => {
  const { paymentClaimId, eventAt, eventId } = d.ssa[0]!;
  return stageMixedSsaMedicarePayment(s, d, { ...coordinates(d), paymentClaimId, eventAt, eventId });
};
function proofCommitment(proof: NonNullable<AuthoritativeState["d2PostedTransactions"]>[ReturnType<typeof accountingTransactionId>]) {
  const binding = JSON.stringify(JSON.parse(canonicalSerialize({
    transactionId: proof.transaction.id, writer: proof.writer, registration: proof.registration,
  }), (_key, item) => item?.$money ? ["USD-money", item.$money.currency, item.$money.amount] : item));
  return idempotencyKey("d2-shared:posted-proof", `sha256:${sha256(binding)}`);
}

function coldDraft(state: AuthoritativeState): AuthoritativeState {
  return { ...state, accounts: { ...state.accounts }, liabilities: { ...state.liabilities }, obligations: { ...state.obligations },
    ...(state.ssaMedicarePayments === undefined ? {} : { ssaMedicarePayments: { ...state.ssaMedicarePayments } }),
    ...(state.d2PostedTransactions === undefined ? {} : { d2PostedTransactions: { ...state.d2PostedTransactions } }),
    medicareRouteMonths: { ...state.medicareRouteMonths }, medicareRouteDueCoverage: { ...state.medicareRouteDueCoverage },
    identities: { postedTransactionIds: [...state.identities.postedTransactionIds],
      recognitionIds: [...state.identities.recognitionIds], settlementIds: [...state.identities.settlementIds],
      generatedOccurrenceKeys: [...state.identities.generatedOccurrenceKeys], externalIdempotencyKeys: [...state.identities.externalIdempotencyKeys] } };
}

function legacy(month: Month, before: AuthoritativeState, adjust?: (cash: VerticalSlice2Input) => VerticalSlice2Input) {
  const { input, document } = month;
  const { kernel, context: base } = nativeIrmaaFixture(1, "500", 2);
  const runContext = createRunContext({ ...base, ...coordinates(input) });
  const attached = attachMedicareBank({ kernel, request: document.request, asOf: civilDate(runContext.asOf.slice(0, 10)),
    representations: [], version: "medicare-bank/v2", irmaaPins: document.irmaaPins,
    confirmed: input.bank.map(({ source }) => ({ ...book.expectedExpenses.get(source.original.sourceId)!.confirmation,
      householdExpenseSource: source })) });
  expect(attached.diagnostics).toStrictEqual([]);
  const cash = adjust ? adjust(attached.kernel.cash!.input) : attached.kernel.cash!.input;
  const primitiveState = createPrimitiveRuntimeStateStore();
  const prepared = prepareVerticalSlice2Period(runContext, cash, kernel.horizon.periods[0]!, before, primitiveState);
  expect(prepared.occurrences).toHaveLength(1);
  const args = [prepared, prepared.occurrences[0]!, prepared.state, prepared.primitiveState, cash, runContext] as const;
  const detail = executePreparedVerticalSlice2Occurrence(...args);
  const sink = new SummaryOperationSink(USD);
  const summary = executePreparedVerticalSlice2Occurrence(...args, sink);
  expect(equal(detail.state, summary.state)).toBe(true);
  for (const key of ["recurringExpenseRecognized", "expenseCashSettlement", "outstandingExpenseObligations",
    "constraintOutcomes", "liquidityShortfalls", "diagnostics"] as const) {
    expect(equal(detail.period[key], summary.summary[key])).toBe(true);
  }
  expect(sink.snapshot().witnesses).toStrictEqual(detail.period.transactions.map(tx => canonicalSerialize({
    id: tx.id, type: tx.type, date: tx.date, legs: tx.legs,
  })));
  return detail;
}

afterEach(() => {
  for (const key of Object.keys(book.controls) as (keyof typeof book.controls)[]) delete book.controls[key];
  for (const month of [both, partA, partB, partD, opposing, zero, ...months]) {
    delete month.publishers.controls.route;
    month.reset();
  }
});

describe("isolated mixed Medicare BANK writer", () => {
  it.each([
    [partB, "part_b", 0, "100.01", "80", "20.01", true],
    [partD, "part_d", 0, "120", "120", "0", true],
    [partD, "part_d", 0, "119.99", "120", "119.99", false],
    [partA, "part_a", 1, "10.17", "10.17", "0", true],
    [partA, "part_a", 1, "0", "10.17", "0", false],
  ] as const)("shares the actual VS2 writer for exact cents and physical identities (%#)", (month, part, payer, cash, due, closing, paid) => {
    const { descriptor } = prepare(month.input);
    const event = bankEvent(descriptor, partOf(part));
    const address = descriptor.bank[0]!;
    const original = book.expectedExpenses.get(address.source.original.sourceId)!.original;
    const before = opening(cash, payer), bytes = canonicalSerialize(before);
    const actual = stage(before, descriptor, event.claimId);
    const direct = legacy(month, before);
    expect(isAuthoritativeCheckpointSnapshot(actual)).toBe(true);
    expect(Object.isFrozen(actual)).toBe(true);
    expect(equal(actual.accounts, direct.state.accounts)).toBe(true);
    expect(equal(actual.liabilities, direct.state.liabilities)).toBe(true);
    expect(equal(actual.obligations, direct.state.obligations)).toBe(true);
    if (paid) {
      expect(actual.d2PostedTransactions).toBeDefined();
      expect(direct.state.d2PostedTransactions).toBeDefined();
      expect(equal(actual.d2PostedTransactions, direct.state.d2PostedTransactions)).toBe(true);
    } else {
      expect(actual.d2PostedTransactions).toBeUndefined();
      expect(direct.state.d2PostedTransactions).toBeUndefined();
    }
    amount(actual.accounts[bank(payer)]!.cash, closing);
    amount(actual.accounts[bank(1 - payer)]!.cash, "50000");
    amount(actual.liabilities[payable(part)]!.balance, paid ? "0" : due);
    const physical = actual.obligations[original.claimId]!;
    expect(physical.economicOwnerId).toBe(person(payer));
    amount(physical.originalAmount, due);
    amount(physical.outstandingAmount, paid ? "0" : due);
    const recognition = recognitionId(`recognition:expense:${address.expenseId}:${event.eventAt}`);
    const settlement = settlementId(event.eventId);
    expect([...physical.settlementIds]).toStrictEqual(paid ? [settlement] : []);
    expect([...actual.identities.recognitionIds]).toStrictEqual([recognition]);
    expect([...actual.identities.generatedOccurrenceKeys]).toStrictEqual([original.occurrenceId]);
    expect([...actual.identities.settlementIds]).toStrictEqual(paid ? [settlement] : []);
    expect([...actual.identities.postedTransactionIds]).toStrictEqual(paid
      ? [original.recognition.id, original.settlement.id].sort() : [original.recognition.id]);
    expect(keys(actual.obligations)).toStrictEqual([physical.id]);
    expect(keys(actual.medicareRouteMonths)).toStrictEqual([descriptor.monthKey]);
    expect(keys(actual.medicareRouteDueCoverage)).toStrictEqual([event.claimId]);
    const row = actual.medicareRouteDueCoverage![event.claimId]!;
    const common = { version: "medicare-route-due/v1", monthKey: descriptor.monthKey, eventAt: event.eventAt,
      claimId: event.claimId, expenseId: address.expenseId, occurrenceId: original.occurrenceId, physicalClaimId: original.claimId };
    expect(equal(row, paid ? { ...common, kind: "bank_paid", recognitionTransactionId: original.recognition.id,
      settlementTransactionId: original.settlement.id } : { ...common, kind: "bank_unfunded", recognition: original.recognition })).toBe(true);
    const txs = paid ? [original.recognition, original.settlement] : [original.recognition];
    for (const tx of txs) { assertBalanced(tx); for (const leg of tx.legs) amount(leg.amount, due); }
    expect(equal(direct.period.transactions, txs)).toBe(true);
    expect(direct.period.recognitions[0]!.provenance).toMatchObject({
      sourceId: book.expectedExpenses.get(address.source.original.sourceId)!.confirmation.primitiveIds.recurrence,
      effectiveAt: event.eventAt, generatedOccurrenceKey: original.occurrenceId,
    });
    const commitments = [medicareRouteMonthCommitmentKey(descriptor.monthKey, descriptor), medicareRouteDueCommitmentKey(event.claimId, row)];
    expect(keys(actual.d2PostedTransactions)).toStrictEqual(paid ? [original.settlement.id] : []);
    if (paid) {
      const proof = actual.d2PostedTransactions![original.settlement.id]!;
      expect(proof.writer).toBe("applyAccountingTransactionAtomically/v1");
      expect(equal(proof.transaction, original.settlement)).toBe(true);
      expect(proof.registration).toMatchObject({ kind: "household_domain", role: "original", operationId: settlement,
        evidence: { version: "household-domain-posting/v2", context: original.context, route: address.bankRoute,
          originals: [original.witness], paidExpenseBinding: householdPaidExpenseBinding(original) } });
      commitments.push(proofCommitment(proof));
    }
    expect([...actual.identities.externalIdempotencyKeys]).toStrictEqual(commitments.sort());
    expect(actual.ssaMedicarePayments).toBeUndefined();
    expect(actual.d2SettlementReceipts).toBeUndefined();
    expect(canonicalSerialize(before)).toBe(bytes);
  });

  it.each([
    [household, true, "0", "90", "30", "partially_satisfied"],
    [person(), false, "30", "120", "0", "unfunded"],
  ] as const)("preserves ordinary unsourced VS2 ownership and funding (%#)", (ownerId, allowPartial, cash, unpaid, settled, status) => {
    const result = legacy(partD, opening("30"), input => ({ ...input, expenses: input.expenses.map(({
      householdExpenseSource: _source, sourceTraceRefs: _traces, ...stream
    }) => ({ ...stream, ownerId, fundingPolicy: createFundingPolicy({ ...stream.fundingPolicy, allowPartial }) })) }));
    const [claim] = Object.values(result.state.obligations);
    expect(claim!.economicOwnerId).toBe(ownerId);
    amount(claim!.originalAmount, "120");
    amount(claim!.outstandingAmount, unpaid);
    amount(result.state.liabilities[payable("part_d")]!.balance, unpaid);
    amount(result.state.accounts[bank()]!.cash, cash);
    amount(result.period.expenseCashSettlement, settled);
    expect(result.period.constraintOutcomes[0]!.status).toBe(status);
    amount(result.period.liquidityShortfalls[0]!.shortfallAmount, "90");
    expect(result.period.transactions.map(tx => tx.type)).toStrictEqual(allowPartial
      ? ["expense_recognition", "expense_settlement"] : ["expense_recognition"]);
    expect(result.state.d2PostedTransactions).toBeUndefined();
  });

  it("rejects archive state at the ordinary recurring-expense and household writer entry points", () => {
    const { descriptor } = prepare(mixed.input);
    const archive = stage(opening(), descriptor), bytes = canonicalSerialize(archive);
    const address = descriptor.bank[0]!;
    const { original, confirmation } = book.expectedExpenses.get(address.source.original.sourceId)!;
    const occurrenceId = generatedOccurrenceKey({ scenarioId: descriptor.scenarioId,
      primitiveInstanceId: confirmation.primitiveIds.recurrence, scheduledAt: original.context.eventAt,
      semanticEffectType: "expense-recognition", economicTargetId: confirmation.expenseId });
    const proof = archive.d2PostedTransactions![original.settlement.id]!;
    if (proof.registration.kind !== "household_domain") throw new Error("Expected an actual household proof");
    const evidence = proof.registration.evidence;
    const qualify = vi.fn(() => evidence);
    expect(() => postRecurringExpense(archive, {
      expenseId: confirmation.expenseId, payerId: original.context.personId, bankAccountId: original.context.bankAccountId,
      payableId: confirmation.payable.liabilityId, occurrenceId, at: original.context.eventAt,
      period: original.period, amount: confirmation.obligation.memberObligation, traceRefs: original.recognition.traceRefs!,
      provenance: { factKind: "model_generated", sourceType: "model", sourceId: confirmation.primitiveIds.recurrence,
        effectiveAt: original.context.eventAt, generatedOccurrenceKey: occurrenceId },
      fundingPolicy: createFundingPolicy({ id: fundingPolicyId("test:archive-entry"),
        orderedSources: [{ kind: "cash_account", accountId: original.context.bankAccountId }],
        allowPartial: false, insufficientFundsBehavior: "unfunded" }),
    }, qualify)).toThrow(/Medicare route history requires a future execution mode/);
    expect(qualify).not.toHaveBeenCalled();
    expect(() => applyHouseholdDomainTransactionAtomically(archive, original.settlement, evidence))
      .toThrow(/Medicare route history requires a future execution mode/);
    expect(canonicalSerialize(archive)).toBe(bytes);
  });

  it("appends BANK and SSA in either isolated order and retains exact month, row and proof references", () => {
    const { descriptor } = prepare(mixed.input);
    const before = opening();
    const ssaFirst = stageSsa(before, descriptor), bankFirst = stage(before, descriptor);
    const bankThenSsa = stageSsa(bankFirst, descriptor), ssaThenBank = stage(ssaFirst, descriptor);
    expect(equal(bankThenSsa, ssaThenBank)).toBe(true);
    for (const [first, second] of [[ssaFirst, ssaThenBank], [bankFirst, bankThenSsa]] as const) {
      for (const field of ["medicareRouteMonths", "medicareRouteDueCoverage", "d2PostedTransactions", "ssaMedicarePayments"] as const) {
        for (const [id, value] of Object.entries(first[field] ?? {}))
          expect(Object.getOwnPropertyDescriptor(second[field]!, id)?.value).toBe(value);
      }
    }
    expect(Object.values(ssaThenBank.ssaMedicarePayments!)[0]!.version).toBe("ssa-medicare-payment/v4");
    expect(() => assertMedicareRouteHistoryFrontier(ssaThenBank, before, [descriptor], { ...coordinates(descriptor),
      simulationStart: at("2026-06-01"), committedThrough: at("2026-07-01") })).toThrow(/Missing independently sourced due coverage/);
    expect(() => createIndexedExecutionState(bankFirst)).toThrow();
    const tx = book.expectedExpenses.get(descriptor.bank[0]!.source.original.sourceId)!.original.recognition;
    expect(() => applyAccountingTransactionAtomically(bankFirst, tx)).toThrow();
    expect(() => stage(bankFirst, descriptor)).toThrow(/already has due coverage/);
    const secondSource = prepare(both.input).descriptor;
    expect(() => stage(bankFirst, secondSource)).toThrow(/conflicts with a retained month/);
  });

  it("stages a distinct same-month BANK Part on the actual remaining cash", () => {
    const { descriptor } = prepare(both.input);
    const first = stage(opening("199.99"), descriptor, partOf("part_b"));
    const next = stage(first, descriptor, partOf("part_d"));
    expect(next.medicareRouteMonths![descriptor.monthKey]).toBe(first.medicareRouteMonths![descriptor.monthKey]);
    expect(next.medicareRouteDueCoverage![partOf("part_b")]).toBe(first.medicareRouteDueCoverage![partOf("part_b")]);
    expect(next.medicareRouteDueCoverage![partOf("part_d")]!.kind).toBe("bank_unfunded");
    amount(next.accounts[bank()]!.cash, "119.99");
    amount(next.liabilities[payable("part_b")]!.balance, "0");
    amount(next.liabilities[payable("part_d")]!.balance, "120");
    expect(keys(next.d2PostedTransactions)).toStrictEqual(keys(first.d2PostedTransactions));
  });

  it("rejects foreign coordinates, BANK ownership/kind/currency and a missing or foreign payable", () => {
    const descriptor = prepare(mixed.input).descriptor;
    const before = opening(), bytes = canonicalSerialize(before), event = bankEvent(descriptor);
    for (const change of [{ runId: domainId("run", uuid(999)) }, { scenarioId: domainId("scenario", uuid(999)) },
      { asOf: observation.asOf }, { dataCutoff: observation.dataCutoff }, { eventAt: at("2026-06-04") },
      { eventId: `${event.eventId}:foreign` }, { claimId: partOf("part_b") }, { amount: money("0") }]) {
      expect(() => stageMixedBankMedicarePayment(before, descriptor, { ...event, ...change })).toThrow();
    }
    for (const change of [{ ownerId: person() }, { kind: "savings" as const }, { kind: "cash" as const },
      { cash: money("500", Currency.of("EUR")) }]) {
      const wrong = createAuthoritativeState({ ...before, accounts: { ...before.accounts, [bank()]: { ...before.accounts[bank()]!, ...change } } });
      expect(() => stage(wrong, descriptor)).toThrow();
    }
    const id = payable("part_d");
    for (const liabilities of [{}, { ...before.liabilities, [id]: { id, balance: money("0", Currency.of("EUR")) } }])
      expect(() => stage(createAuthoritativeState({ ...before, liabilities }), descriptor)).toThrow();
    expect(canonicalSerialize(before)).toBe(bytes);
  });

  it("rejects zero and excluded Parts without funding, identities or fabricated evidence", () => {
    const { descriptor, plan } = prepare(zero.input);
    expect(plan.zero.map(row => row.claimId)).toStrictEqual([partOf("part_b")]);
    const before = opening(), bytes = canonicalSerialize(before);
    const event = bankEvent(descriptor);
    const resolve = vi.spyOn(funding, "resolveFunding");
    try {
      for (const claimId of [partOf("part_b"), partOf("part_a")])
        expect(() => stageMixedBankMedicarePayment(before, descriptor, { ...event, claimId })).toThrow(/exact independently selected positive Part/);
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
    expect(canonicalSerialize(before)).toBe(bytes);
    expect(keys(before.d2PostedTransactions)).toStrictEqual([]);
    expect(keys(before.medicareRouteMonths)).toStrictEqual([]);
    expect([...before.identities.postedTransactionIds]).toStrictEqual([]);
  });

  it("rejects existing direct BANK facts under exact and renamed expenses and opposing direct SSA deductions", () => {
    const before = opening();
    const previouslyDirect = legacy(partD, before).state;
    const directDescriptor = prepare(partD.input).descriptor;
    const mixedDescriptor = prepare(mixed.input).descriptor;
    expect(directDescriptor.bank[0]!.expenseId).not.toBe(mixedDescriptor.bank[0]!.expenseId);
    for (const descriptor of [directDescriptor, mixedDescriptor])
      expect(() => stage(previouslyDirect, descriptor)).toThrow(/Actual Medicare event lacks canonical due coverage/);

    const { kernel, context: base } = nativeIrmaaFixture();
    const runContext = createRunContext({ ...base, ...coordinates(opposing.input) });
    const { ssaPublisherId, medicarePublisherId, personId, bankAccountId, eventAt, eventId } = prepare(opposing.input).descriptor.ssa[0]!;
    const overlaid = applyHouseholdExecutionOverlay(kernel, { reconciledOpeningState: before });
    const result = runHouseholdKernel({ runContext, resultTier: "detail", kernel: attachSsaMedicare(overlaid, {
      householdId: household, personId, payments: [], nativePayments: [{ ssaPublisherId, medicarePublisherId, personId, bankAccountId, eventAt, eventId }],
    }) });
    expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
    expect(result.state.obligations[partOf("part_d")]).toBeDefined();
    expect(() => stage(result.state, mixedDescriptor)).toThrow(/Actual Medicare event lacks canonical due coverage/);
    const archive = stage(before, mixedDescriptor);
    expect(() => applyHouseholdExecutionOverlay(kernel, { reconciledOpeningState: archive })).toThrow();
    const summary = runHouseholdKernel({ kernel, runContext });
    expect(createPortableHouseholdReplayArtifact(summary, true)).toBeDefined();
    expect(() => createPortableHouseholdReplayArtifact({ ...summary, state: archive }, true)).toThrow();
  });

  it.each(["500", "119.99"])("requalifies the actual outcome on cold import, warm/cold delta and both observers (%s)", cash => {
    const { descriptor } = prepare(mixed.input);
    const before = opening(cash), bytes = canonicalSerialize(before);
    const warmBefore = stageSsa(before, descriptor);
    const actual = stage(warmBefore, descriptor), cold = coldDraft(actual), coldBefore = coldDraft(warmBefore);
    const change = delta(actual, warmBefore), current = canonicalSerialize(actual);
    expect(equal(createAuthoritativeState(cold), actual)).toBe(true);
    expect(equal(restoreAuthoritativeCheckpointDelta(warmBefore, change), actual)).toBe(true);
    expect(equal(restoreAuthoritativeCheckpointDelta(coldBefore, change), actual)).toBe(true);
    expect(equal(restoreAuthoritativeCheckpointDelta(cold, delta(cold, cold)), actual)).toBe(true);
    observeAuthoritativeSourceHistory(actual, observation);
    requalifyD2SettlementReceiptHistory(actual, observation);

    const boundaries = [() => stage(before, descriptor), () => createAuthoritativeState(cold),
      () => restoreAuthoritativeCheckpointDelta(warmBefore, change), () => restoreAuthoritativeCheckpointDelta(coldBefore, change),
      () => restoreAuthoritativeCheckpointDelta(cold, delta(cold, cold)),
      () => observeAuthoritativeSourceHistory(actual, observation), () => requalifyD2SettlementReceiptHistory(actual, observation)];
    book.controls.expense = () => undefined;
    for (const boundary of boundaries) expect(boundary).toThrow();
    delete book.controls.expense;
    book.controls.bank = inv => inv.query.context.direction === "debit" ? undefined : inv;
    for (const boundary of boundaries) expect(boundary).toThrow();
    delete book.controls.bank;
    book.controls.nativeLegal = (_query, valid) => ({ ...valid, rules: () => undefined });
    for (const boundary of boundaries) expect(boundary).toThrow();
    delete book.controls.nativeLegal;
    mixed.publishers.controls.route = () => undefined;
    for (const boundary of boundaries) expect(boundary).toThrow();
    delete mixed.publishers.controls.route;

    // Allow the historical reads and withdraw only the current BANK permission.
    book.controls.bank = inv => inv.query.context.direction === "debit" && inv.checkedAt === observation.asOf ? undefined : inv;
    expect(() => observeAuthoritativeSourceHistory(actual, observation)).toThrow();
    expect(() => requalifyD2SettlementReceiptHistory(actual, observation)).toThrow();
    expect(canonicalSerialize(actual)).toBe(current);
    expect(canonicalSerialize(before)).toBe(bytes);
  });

  it.each(["500", "119.99"])("requires the separate paid-expense port on cold import, delta and outward observation (%s)", cash => {
    const { descriptor } = prepare(mixed.input);
    const before = stageSsa(opening(cash), descriptor), actual = stage(before, descriptor);
    const append = delta(actual, before), coldBefore = coldDraft(before), cold = coldDraft(actual);
    const states = [before, coldBefore, actual, cold];
    const bytes = states.map(canonicalSerialize);
    const refused = vi.fn(() => undefined);
    book.controls.paidExpense = refused;
    // The dedicated descriptor reader keeps authenticating the same original.
    expect(equal(prepare(mixed.input, observation).descriptor, descriptor)).toBe(true);
    expect(refused).not.toHaveBeenCalled();
    expect(() => createAuthoritativeState(cold)).toThrow(/economic ORIGINAL/);
    for (const prior of [before, coldBefore])
      expect(() => restoreAuthoritativeCheckpointDelta(prior, append)).toThrow(/economic ORIGINAL/);
    book.controls.paidExpense = original => original.checkedAt === observation.asOf ? undefined : original;
    expect(() => observeAuthoritativeSourceHistory(actual, observation)).toThrow(/economic ORIGINAL/);
    expect(() => requalifyD2SettlementReceiptHistory(actual, observation)).toThrow(/economic ORIGINAL/);
    expect(states.map(canonicalSerialize)).toStrictEqual(bytes);
  });

  it.each(["500", "0"])("rolls back failed generic expense qualification and late publisher changes (%s)", cash => {
    const { descriptor } = prepare(mixed.input);
    const before = opening(cash), bytes = canonicalSerialize(before);
    const refused = vi.fn(() => undefined);
    book.controls.paidExpense = refused;
    expect(() => stage(before, descriptor)).toThrow(/economic ORIGINAL/);
    expect(refused).toHaveBeenCalledTimes(1);
    mixed.reset();
    let paidReads = 0;
    book.controls.paidExpense = original => { paidReads++; return original; };
    stage(before, descriptor);
    const routeReads = mixed.publishers.meter.route.reads, expenseReads = mixed.meter.expense.reads;
    const finalPaidRead = paidReads;
    expect(finalPaidRead).toBeGreaterThan(1);
    paidReads = 0;
    book.controls.paidExpense = original => ++paidReads === finalPaidRead ? undefined : original;
    expect(() => stage(before, descriptor)).toThrow(/economic ORIGINAL/);
    expect(paidReads).toBe(finalPaidRead);
    delete book.controls.paidExpense;
    mixed.reset();
    mixed.publishers.controls.route = (inv, count) => count === routeReads ? undefined : inv;
    expect(() => stage(before, descriptor)).toThrow();
    expect(mixed.publishers.meter.route.reads).toBe(routeReads);
    delete mixed.publishers.controls.route;
    mixed.reset();
    book.controls.expense = (doc, count) => count === expenseReads ? {
      ...doc, original: { ...doc.original, occurrenceId: `${doc.original.occurrenceId}:changed` },
    } : doc;
    expect(() => stage(before, descriptor)).toThrow();
    expect(mixed.meter.expense.reads).toBe(expenseReads);
    expect(canonicalSerialize(before)).toBe(bytes);
  });

  it("reobserves a recognition-only checkpoint with no posting proof archive", () => {
    const { descriptor } = prepare(partA.input);
    const archive = stage(opening("0", 1), descriptor);
    expect(archive.d2PostedTransactions).toBeUndefined();
    requalifyD2SettlementReceiptHistory(archive, observation);
    book.controls.expense = doc => doc.original.checkedAt === observation.asOf ? undefined : doc;
    expect(() => requalifyD2SettlementReceiptHistory(archive, observation)).toThrow();
    expect(() => observeAuthoritativeSourceHistory(archive, observation)).toThrow();
  });

  it("rejects changed cold identities, rows, actual journals, posted proof and neighboring SSA receipt", () => {
    const { descriptor } = prepare(mixed.input);
    const event = bankEvent(descriptor), before = opening();
    const paid = coldDraft(stage(stageSsa(before, descriptor), descriptor));
    const unpaid = coldDraft(stage(opening("0"), descriptor));
    const paidRow = paid.medicareRouteDueCoverage![event.claimId]!, unpaidRow = unpaid.medicareRouteDueCoverage![event.claimId]!;
    if (paidRow.kind !== "bank_paid" || unpaidRow.kind !== "bank_unfunded") throw new Error("Expected both actual BANK outcomes");
    const withRow = (state: AuthoritativeState, old: BankDue, row: BankDue): AuthoritativeState => ({
      ...state, medicareRouteDueCoverage: { ...state.medicareRouteDueCoverage, [event.claimId]: row },
      identities: { ...state.identities, externalIdempotencyKeys: state.identities.externalIdempotencyKeys
        .filter(id => id !== medicareRouteDueCommitmentKey(event.claimId, old)).concat(medicareRouteDueCommitmentKey(event.claimId, row)).sort() },
    });
    const posted = paid.d2PostedTransactions![paidRow.settlementTransactionId]!;
    const wrongJournal = { ...unpaidRow.recognition, date: at("2026-06-02") };
    const forgeries = [
      { ...paid, medicareRouteDueCoverage: {} },
      { ...paid, medicareRouteMonths: {} },
      { ...paid, ssaMedicarePayments: {} },
      { ...paid, medicareRouteMonths: { [descriptor.monthKey]: { ...descriptor, digest: `sha256:${"0".repeat(64)}` } } },
      { ...paid, d2PostedTransactions: {} },
      { ...paid, d2PostedTransactions: { ...paid.d2PostedTransactions, [paidRow.settlementTransactionId]: {
        ...posted, transaction: { ...posted.transaction, legs: posted.transaction.legs.slice().reverse() },
      } } },
      { ...paid, identities: { ...paid.identities, generatedOccurrenceKeys: [] } },
      { ...paid, identities: { ...paid.identities,
        postedTransactionIds: paid.identities.postedTransactionIds.filter(id => id !== paidRow.recognitionTransactionId) } },
      withRow(paid, paidRow, unpaidRow),
      withRow(unpaid, unpaidRow, paidRow),
      withRow(unpaid, unpaidRow, { ...unpaidRow, recognition: wrongJournal }),
    ];
    for (const forgery of forgeries) expect(() => createAuthoritativeState(forgery)).toThrow();
  });

  it("rejects forged paid and unfunded BANK deltas without changing warm or cold openings", () => {
    const { descriptor } = prepare(mixed.input);
    const event = bankEvent(descriptor);
    const paidBefore = stageSsa(opening(), descriptor), unpaidBefore = stageSsa(opening("0"), descriptor);
    const paid = stage(paidBefore, descriptor), unpaid = stage(unpaidBefore, descriptor);
    const paidRow = paid.medicareRouteDueCoverage![event.claimId]!, unpaidRow = unpaid.medicareRouteDueCoverage![event.claimId]!;
    if (paidRow.kind !== "bank_paid" || unpaidRow.kind !== "bank_unfunded") throw new Error("Expected both actual BANK outcomes");
    const proof = paid.d2PostedTransactions![paidRow.settlementTransactionId]!;
    if (proof.registration.kind !== "household_domain" || proof.registration.evidence.version !== "household-domain-posting/v2")
      throw new Error("Expected a paid-v2 expense proof");
    const alteredProof = { ...proof, registration: { ...proof.registration, evidence: {
      ...proof.registration.evidence, paidExpenseBinding: "0".repeat(64),
    } } };
    const withCommitment = (append: AuthoritativeCheckpointDelta, replaced: string | undefined, added: string) => ({
      ...append.identities, externalIdempotencyKeys: { ...append.identities.externalIdempotencyKeys!,
        add: [...append.identities.externalIdempotencyKeys!.add.filter(id => id !== replaced), added].sort() },
    });
    const withRow = (append: AuthoritativeCheckpointDelta, oldRow: BankDue, row: BankDue): AuthoritativeCheckpointDelta => ({
      records: { ...append.records, medicareRouteDueCoverage: { ...append.records.medicareRouteDueCoverage!,
        set: { [event.claimId]: row } } },
      identities: withCommitment(append, medicareRouteDueCommitmentKey(event.claimId, oldRow),
        medicareRouteDueCommitmentKey(event.claimId, row)),
    });
    const withProof = (append: AuthoritativeCheckpointDelta, oldProof?: typeof proof, newProof = proof): AuthoritativeCheckpointDelta => ({
      records: { ...append.records, d2PostedTransactions: { ...append.records.d2PostedTransactions!,
        set: { [newProof.transaction.id]: newProof } } },
      identities: withCommitment(append, oldProof && proofCommitment(oldProof), proofCommitment(newProof)),
    });
    const withoutRecognition = (append: AuthoritativeCheckpointDelta): AuthoritativeCheckpointDelta => ({
      ...append, identities: { ...append.identities, postedTransactionIds: { ...append.identities.postedTransactionIds!,
        add: append.identities.postedTransactionIds!.add.filter(id => id !== paidRow.recognitionTransactionId) } },
    });
    const paidDelta = delta(paid, paidBefore), unpaidDelta = delta(unpaid, unpaidBefore);
    for (const [before, forgeries] of [[paidBefore, [withRow(paidDelta, paidRow, unpaidRow),
      withRow(paidDelta, paidRow, { ...paidRow, recognitionTransactionId: accountingTransactionId("tx:forged-recognition") }),
      withProof(paidDelta, proof, alteredProof), withoutRecognition(paidDelta)]],
    [unpaidBefore, [withRow(unpaidDelta, unpaidRow, paidRow), withRow(unpaidDelta, unpaidRow, {
      ...unpaidRow, recognition: { ...unpaidRow.recognition, date: at("2026-06-02") },
    }), withProof(unpaidDelta), withoutRecognition(unpaidDelta)]]] as const) {
      for (const prior of [before, coldDraft(before)]) {
        const bytes = canonicalSerialize(prior);
        for (const forged of forgeries) {
          expect(() => restoreAuthoritativeCheckpointDelta(prior, forged)).toThrow();
          expect(canonicalSerialize(prior)).toBe(bytes);
        }
      }
    }
  });

  it("retains bounded 1/12/24 fixed-size actual appends after SSA v4 and reobserves each owner", () => {
    const seed = prepare(mixed.input).descriptor;
    let prior = stageSsa(opening("1440"), seed);
    const initial = prior;
    const reads = (month: Month) => [month.publishers.meter.route.reads, month.meter.ssa.reads,
      month.meter.medicare.reads, month.meter.bank.reads, month.meter.expense.reads];
    const assertEventReads = (month: Month, descriptor: MedicareRouteMonthDescriptor) => {
      const credit = month.eventReads.get(descriptor.ssa[0]!.eventId)!;
      const debit = month.eventReads.get(descriptor.bank[0]!.eventId)!;
      for (const count of [credit.ssa, credit.medicare, credit.bank, debit.bank, debit.expense, month.publishers.meter.route.reads]) {
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThanOrEqual(20);
      }
      expect([credit.expense, debit.ssa, debit.medicare]).toStrictEqual([0, 0, 0]);
      return debit.expense;
    };
    const assertOutcomeReads = (expenseReads: readonly number[]) => {
      // June already has an SSA due row, so its same-month requalification
      // is covered by the per-event bounds, separately from disjoint months.
      const paid = expenseReads.slice(1, 12), unpaid = expenseReads.slice(12);
      expect(new Set(paid).size).toBe(1);
      expect(new Set(unpaid).size).toBe(1);
      expect(paid[0]!).toBeGreaterThan(unpaid[0]!);
    };
    const descriptors: MedicareRouteMonthDescriptor[] = [];
    const appendExpenseReads: number[] = [];
    const samples: { bytes: number; rows: number; proofs: number }[] = [];
    let bytes = 0, rows = 0, proofs = 0;
    for (const [i, month] of months.entries()) {
      const descriptor = prepare(month.input).descriptor;
      month.reset();
      const disjoint = months.slice(0, i);
      const priorReads = disjoint.map(reads);
      const next = stage(prior, descriptor);
      expect(disjoint.map(reads)).toStrictEqual(priorReads);
      descriptors.push(next.medicareRouteMonths![descriptor.monthKey]!);
      appendExpenseReads.push(assertEventReads(month, descriptor));
      for (const count of reads(month)) {
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThanOrEqual(20);
      }
      for (const field of ["medicareRouteMonths", "medicareRouteDueCoverage", "d2PostedTransactions", "ssaMedicarePayments"] as const) {
        for (const [id, value] of Object.entries(prior[field] ?? {}))
          expect(Object.getOwnPropertyDescriptor(next[field]!, id)?.value).toBe(value);
      }
      const change = delta(next, prior);
      expect(keys(change.records.medicareRouteMonths!.set)).toStrictEqual(i === 0 ? [] : [descriptor.monthKey]);
      expect(keys(change.records.medicareRouteDueCoverage!.set)).toStrictEqual([descriptor.bank[0]!.claimId]);
      expect(next.medicareRouteDueCoverage![descriptor.bank[0]!.claimId]!.kind).toBe(i < 12 ? "bank_paid" : "bank_unfunded");
      expect(keys(change.records.ssaMedicarePayments!.set)).toStrictEqual([]);
      const count = keys(change.records.d2PostedTransactions!.set).length;
      expect(count).toBe(i < 12 ? 1 : 0);
      proofs += count;
      rows += keys(change.records.medicareRouteDueCoverage!.set).length;
      const size = Buffer.byteLength(canonicalSerialize(change));
      expect(size).toBeLessThan(20_000);
      bytes += size;
      prior = next;
      if ([1, 12, 24].includes(i + 1)) samples.push({ bytes, rows, proofs });
    }
    expect(samples.map(({ rows, proofs }) => [rows, proofs])).toStrictEqual([[1, 1], [12, 12], [24, 12]]);
    assertOutcomeReads(appendExpenseReads);
    expect(samples[2]!.bytes / samples[1]!.bytes).toBeLessThanOrEqual(2.1);
    amount(prior.accounts[bank()]!.cash, "0");
    amount(prior.liabilities[payable("part_d")]!.balance, "1440");
    expect(Object.values(prior.ssaMedicarePayments!)[0]).toBe(Object.values(initial.ssaMedicarePayments!)[0]);
    for (const month of months) month.reset();
    const current = { ssa: new Set<string>(), medicare: new Set<string>(), credit: new Set<string>(), debit: new Set<string>(),
      expense: new Set<string>(), route: new Set<string>() };
    book.controls.ssa = inv => {
      if (inv.checkedAt === observation.asOf && inv.completeThrough === observation.dataCutoff) current.ssa.add(inv.event.eventId);
      return inv;
    };
    book.controls.medicare = inv => {
      if (inv.checkedAt === observation.asOf && inv.completeThrough === observation.dataCutoff) current.medicare.add(inv.event.eventId);
      return inv;
    };
    book.controls.bank = inv => {
      if (inv.checkedAt === observation.asOf && inv.completeThrough === observation.dataCutoff)
        current[inv.query.context.direction].add(inv.query.context.eventId);
      return inv;
    };
    book.controls.expense = doc => {
      if (doc.original.checkedAt === observation.asOf && doc.original.completeThrough === observation.dataCutoff)
        current.expense.add(doc.original.context.eventId);
      return doc;
    };
    for (const month of months) month.publishers.controls.route = inv => {
      if (inv.query.asOf === observation.asOf && inv.query.dataCutoff === observation.dataCutoff)
        current.route.add(canonicalSerialize({ publisherId: inv.publisherId, query: inv.query }));
      return inv;
    };
    observeAuthoritativeSourceHistory(prior, observation);
    const ssaEvents = descriptors.flatMap(d => d.ssa.map(event => event.eventId)).sort();
    const bankEvents = descriptors.flatMap(d => d.bank.map(event => event.eventId)).sort();
    expect([...current.ssa].sort()).toStrictEqual(ssaEvents);
    expect([...current.medicare].sort()).toStrictEqual(ssaEvents);
    expect([...current.credit].sort()).toStrictEqual(ssaEvents);
    expect([...current.debit].sort()).toStrictEqual(bankEvents);
    expect([...current.expense].sort()).toStrictEqual(bankEvents);
    expect([...current.route].sort()).toStrictEqual(descriptors.map(({ reference }) => canonicalSerialize({
      publisherId: reference.publisherId, query: { ...reference.query, ...observation },
    })).sort());
    assertOutcomeReads(months.map((month, i) => assertEventReads(month, descriptors[i]!)));
  }, 30_000);
});
