import { afterEach, describe, expect, it } from "vitest";
import { ValidationError } from "../../../../src/diagnostics/index.js";
import { generatedOccurrenceKey, idempotencyKey } from "../../../../src/identity/index.js";
import { calculationTraceId, calculationTraceRef, freezeTraceRefs } from "../../../../src/lineage/index.js";
import { claimId, recognitionId, settlementId } from "../../../../src/semantics/identity.js";
import {
  applyAccountingTransactionAtomically, assertMedicareRouteHistoryFrontier, authoritativeCheckpointDelta,
  cloneAuthoritativeState, createAuthoritativeState, createIndexedExecutionState, materializeExecutionState,
  medicareRouteDueCommitmentKey, medicareRouteInventoryKey, medicareRouteMonthCommitmentKey,
  observeMedicareRouteHistory, registerAuthoritativeIdentity, restoreAuthoritativeCheckpointDelta,
  snapshotAuthoritativeCheckpoint, validateMedicareRouteHistoryStructure,
  type AuthoritativeCheckpointDelta, type AuthoritativeState, type MedicareRouteDueRecord,
} from "../../../../src/state/index.js";
import { irmaaOriginalDigest } from "../../../../src/simulation/d2/health/medicare/originalBinding/index.js";
import { attachMedicareBank } from "../../../../src/simulation/d2/integration/medicareBank/index.js";
import { prepareMedicareRouteMonthDescriptor as prepare, type QualifiedMedicareRouteMonth } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { attachSsaMedicare } from "../../../../src/simulation/d2/integration/ssaMedicare/index.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { compileHouseholdKernel } from "../../../../src/simulation/r3/compiledHousehold.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { canonicalSerialize, createInputFingerprint, createRunContext } from "../../../../src/simulation/run.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { nativeIrmaaFixture } from "../medicareBank/irmaaScenario.js";
import { bank, household, person } from "../medicareBank/scenario.js";
import { expandedWire, wireField, wireItems } from "../sharedReceipts/wireFixture.js";
import { nativeMonthBook } from "./nativeMonthScenario.js";
import { observation } from "./scenario.js";

const book = nativeMonthBook();
const bd = book.author("2026-06", [{ award: false, ssaParts: [], base: { part_b: "80.11", part_d: "120.07" },
  surcharge: { b: "23.47", d: "12.36" } }]);
const partA = book.author("2026-06", [{ award: false, elected: ["part_a"], base: { part_a: "10.17" } }]);
const ssaBd = book.author("2026-06", [{ ssaParts: ["part_b", "part_d"] }]);
const ssaNone = book.author("2026-06", [{ elected: [] }]);
const otherMember = book.author("2026-06", [{ award: false, elected: [] }, { ssaParts: ["part_b", "part_d"] }]);
const zero = book.author("2026-06", [{ award: false, elected: ["part_a"], base: { part_a: "0" } }]);
const inventoryMonths = Array.from({ length: 24 }, (_, n) => book.author(
  `${2026 + Math.floor(n / 12)}-${String(1 + n % 12).padStart(2, "0")}`, [{ award: false, elected: [] }]));
book.install();

type Month = ReturnType<typeof book.author>;
type Rows = Record<string, MedicareRouteDueRecord>;
const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const equal = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
const delta = (after: AuthoritativeState, before: AuthoritativeState) => authoritativeCheckpointDelta(after, before, equal);
const empty = () => createAuthoritativeState();

function expectExact(actual: unknown, expected: unknown): void {
  expect(actual).toEqual(expected);
  expect(canonicalSerialize(actual)).toBe(canonicalSerialize(expected));
}

afterEach(() => {
  for (const key of Object.keys(book.controls) as (keyof typeof book.controls)[]) delete book.controls[key];
  for (const month of [bd, partA, ssaBd, ssaNone, otherMember, zero, ...inventoryMonths]) {
    delete month.publishers.controls.route;
    month.reset();
  }
});

function nonmonetaryRows(month: Month, { descriptor, plan }: QualifiedMedicareRouteMonth): Rows {
  const { householdId, period } = descriptor.reference.query;
  const base = { version: "medicare-route-due/v1", monthKey: descriptor.monthKey } as const;
  const rows: Rows = {};
  // Synthetic archive coverage from the independently authored originals.
  for (const inventory of month.document.request.inventories) {
    const personId = person(Number(inventory.personId.slice(-12)) - 10);
    rows[medicareRouteInventoryKey(householdId, personId, period.start)] = {
      ...base, personId, kind: "inventory", eventAt: at(inventory.eventAt),
      inventoryDigest: irmaaOriginalDigest({ domain: "medicare-route-member-inventory/v1", inventory }),
      excluded: plan.excluded.filter(row => row.personId === personId).map(({ part, reason, sourceId }) => ({ part, reason, sourceId })),
    };
  }
  for (const row of plan.zero) {
    rows[row.claimId] = { ...base, kind: "zero", claimId: claimId(row.claimId), eventAt: at(row.collectionAt),
      evidenceDigest: irmaaOriginalDigest({ domain: "medicare-route-zero/v1", row }) };
  }
  return rows;
}

function archiveDraft(state: AuthoritativeState, descriptor: QualifiedMedicareRouteMonth["descriptor"], rows: Rows) {
  return { ...state, medicareRouteMonths: { [descriptor.monthKey]: descriptor }, medicareRouteDueCoverage: rows,
    identities: { ...state.identities, externalIdempotencyKeys: [...state.identities.externalIdempotencyKeys,
      medicareRouteMonthCommitmentKey(descriptor.monthKey, descriptor),
      ...Object.entries(rows).map(([key, record]) => medicareRouteDueCommitmentKey(key, record))].sort() } };
}

function runBank(month: Month, cash: string) {
  const { input, document } = month;
  const { query } = input.reference;
  const { kernel, context } = nativeIrmaaFixture(1, cash);
  const runContext = createRunContext({ ...context, runId: input.runId, scenarioId: input.scenarioId,
    asOf: query.asOf, dataCutoff: query.dataCutoff });
  const prepared = prepare(input);
  const confirmed = input.bank.map(({ source }) => ({ ...book.expectedExpenses.get(source.original.sourceId)!.confirmation,
    householdExpenseSource: source }));
  const attached = attachMedicareBank({ kernel, request: document.request, asOf: civilDate(query.asOf.slice(0, 10)),
    confirmed, representations: [], ...(document.irmaaPins.length ? { version: "medicare-bank/v2", irmaaPins: document.irmaaPins } : {}) });
  expect(attached.diagnostics).toEqual([]);
  const result = runHouseholdKernel({ kernel: attached.kernel, runContext, resultTier: "detail" });
  expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
  const rows = nonmonetaryRows(month, prepared);
  const amounts: string[] = [];
  for (const address of input.bank) {
    const { original, confirmation } = book.expectedExpenses.get(address.source.original.sourceId)!;
    const recognition = result.periods[0]!.transactions.find(tx => tx.id === original.recognition.id)!;
    expectExact(recognition, original.recognition);
    const proof = result.state.d2PostedTransactions?.[original.settlement.id];
    amounts.push(confirmation.obligation.memberObligation.amount.toString());
    const occurrenceId = result.state.identities.generatedOccurrenceKeys.find(id => id === original.occurrenceId);
    if (occurrenceId === undefined) throw new Error("BANK writer omitted the independent expense occurrence");
    expect(occurrenceId).toBe(original.occurrenceId);
    expect(occurrenceId).toBe(generatedOccurrenceKey({ scenarioId: runContext.scenarioId, scheduledAt: recognition.date,
      primitiveInstanceId: confirmation.primitiveIds.recurrence, semanticEffectType: "expense-recognition", economicTargetId: address.expenseId }));
    const base = { version: "medicare-route-due/v1", monthKey: prepared.descriptor.monthKey,
      eventAt: recognition.date, claimId: claimId(address.claimId), expenseId: address.expenseId,
      physicalClaimId: claimId(original.claimId), occurrenceId } as const;
    rows[address.claimId] = proof
      ? { ...base, kind: "bank_paid", recognitionTransactionId: recognition.id, settlementTransactionId: proof.transaction.id }
      : { ...base, kind: "bank_unfunded", recognition };
    expectExact(result.state.obligations[original.claimId]!.outstandingAmount,
      proof ? money("0") : confirmation.obligation.memberObligation);
  }
  return { ...prepared, rows, result, runContext, kernel, amounts };
}

function runSsa(month: Month) {
  const prepared = prepare(month.input), { descriptor } = prepared;
  const { query } = descriptor.reference;
  const { kernel, context, state } = nativeIrmaaFixture(1, "1000");
  const event = descriptor.ssa[0]!;
  const opening = createAuthoritativeState({ ...state, accounts: { ...state.accounts,
    [event.bankAccountId]: { id: event.bankAccountId, kind: "checking", ownerId: household, cash: money("1000") } } });
  const base = applyHouseholdExecutionOverlay(kernel, { reconciledOpeningState: opening });
  const runContext = createRunContext({ ...context, runId: descriptor.runId, scenarioId: descriptor.scenarioId,
    asOf: query.asOf, dataCutoff: query.dataCutoff });
  const { ssaPublisherId, medicarePublisherId, personId, bankAccountId, eventAt, eventId } = event;
  const result = runHouseholdKernel({ runContext, resultTier: "detail", kernel: attachSsaMedicare(base, {
    householdId: household, personId, payments: [], nativePayments: [{ ssaPublisherId, medicarePublisherId, personId, bankAccountId, eventAt, eventId }],
  }) });
  expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
  const [payment] = Object.values(result.state.ssaMedicarePayments ?? {});
  if (payment === undefined) throw new Error("Expected the native SSA payment");
  const rows = nonmonetaryRows(month, prepared);
  rows[event.paymentClaimId] = { version: "medicare-route-due/v1", kind: "ssa", eventAt, monthKey: descriptor.monthKey,
    paymentClaimId: claimId(event.paymentClaimId), paymentKey: payment.id, transactionId: payment.transaction.id,
    positivePartClaimIds: payment.requests.map(request => request.claim.id).sort() };
  return { descriptor, result, opening, runContext, rows, payment, event };
}

const inventoryOnly = (rows: Rows): Rows => Object.fromEntries(Object.entries(rows).filter(([, row]) => row.kind === "inventory"));

// Delta the independently valid legacy roots and retain both archive maps.
function actualChange(after: AuthoritativeState, before: AuthoritativeState): AuthoritativeCheckpointDelta {
  const change = delta(after, before);
  const unchanged = { present: true, set: {}, remove: [] };
  return { ...change, records: { ...change.records, medicareRouteMonths: unchanged, medicareRouteDueCoverage: unchanged } };
}

function expectUnavailableRouteInventory(action: () => unknown): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof ValidationError)) {
    throw new Error("Expected a route inventory ValidationError", { cause: thrown });
  }
  expect(thrown.issues).toStrictEqual([{
    severity: "error",
    code: "MEDICARE_ROUTE_ORIGINAL_NOT_ADMITTED",
    entityType: "medicare_route",
    message: "Complete route publisher inventory required",
  }]);
}

function refuseActualChange(prior: AuthoritativeState, change: AuthoritativeCheckpointDelta, message?: RegExp): void {
  const priorBytes = canonicalSerialize(prior), deltaBytes = canonicalSerialize(change);
  const restore = () => restoreAuthoritativeCheckpointDelta(prior, change);
  if (message === undefined) expectUnavailableRouteInventory(restore);
  else expect(restore).toThrow(message);
  expect(canonicalSerialize(prior)).toBe(priorBytes);
  expect(canonicalSerialize(change)).toBe(deltaBytes);
}

function rawInventoryHistory() {
  const month = inventoryMonths[0]!;
  const prepared = prepare(month.input);
  const rows = nonmonetaryRows(month, prepared);
  const raw = archiveDraft(empty(), prepared.descriptor, rows);
  return { month, descriptor: prepared.descriptor, rows, raw, unchanged: delta(raw, raw) };
}

function disjointInventoryAppend() {
  const month = inventoryMonths[1]!;
  const prepared = prepare(month.input);
  const raw = archiveDraft(empty(), prepared.descriptor, nonmonetaryRows(month, prepared));
  return { month, raw, append: delta(createAuthoritativeState(raw), empty()) };
}

function combineStandaloneWriters(debit: AuthoritativeState, credit: AuthoritativeState): AuthoritativeState {
  const a = debit.identities, b = credit.identities;
  return createAuthoritativeState({ ...debit,
    accounts: { ...credit.accounts, ...debit.accounts },
    liabilities: { ...credit.liabilities, ...debit.liabilities },
    obligations: { ...credit.obligations, ...debit.obligations },
    ssaMedicarePayments: credit.ssaMedicarePayments!,
    d2PostedTransactions: { ...credit.d2PostedTransactions, ...debit.d2PostedTransactions },
    identities: {
      postedTransactionIds: [...a.postedTransactionIds, ...b.postedTransactionIds],
      recognitionIds: [...a.recognitionIds, ...b.recognitionIds],
      settlementIds: [...a.settlementIds, ...b.settlementIds],
      generatedOccurrenceKeys: [...a.generatedOccurrenceKeys, ...b.generatedOccurrenceKeys],
      externalIdempotencyKeys: [...a.externalIdempotencyKeys, ...b.externalIdempotencyKeys],
    },
  });
}

describe("independently sourced Medicare route archive", () => {
  it.each([
    ["paid B/D", bd, "1000", "763.99", ["103.58", "132.43"], "bank_paid"],
    ["unfunded B/D", bd, "1", "1", ["103.58", "132.43"], "bank_unfunded"],
    ["paid non-B/D", partA, "1000", "989.83", ["10.17"], "bank_paid"],
    ["unfunded non-B/D", partA, "1", "1", ["10.17"], "bank_unfunded"],
  ] as const)("qualifies %s BANK writer journals and archive evidence", (_, month, cash, closing, amounts, kind) => {
    const { descriptor, rows, result, amounts: actualAmounts, runContext } = runBank(month, cash);
    expect(actualAmounts).toEqual(amounts);
    expectExact(result.state.accounts[bank()]!.cash, money(closing));
    expect(Object.values(rows).filter(row => row.kind === kind)).toHaveLength(amounts.length);
    expect(Object.values(result.state.d2PostedTransactions ?? {})).toHaveLength(kind === "bank_paid" ? amounts.length : 0);
    const state = createAuthoritativeState(archiveDraft(result.state, descriptor, rows));
    observeMedicareRouteHistory(state, observation);
    assertMedicareRouteHistoryFrontier(state, empty(), [descriptor], { ...runContext, committedThrough: runContext.simulationEnd });
    const baseline = snapshotAuthoritativeCheckpoint(result.state);
    const snapshot = snapshotAuthoritativeCheckpoint(cloneAuthoritativeState(state));
    const change = delta(snapshot, baseline);
    const restored = restoreAuthoritativeCheckpointDelta(baseline, change);
    expect(equal(materializeExecutionState(restored), state)).toBe(true);
    expectExact(delta(restored, baseline), change);

    const before = canonicalSerialize(restored);
    const [key, original] = Object.entries(rows).find(([, row]) => row.kind === kind)!;
    if (original.kind !== "bank_paid" && original.kind !== "bank_unfunded") throw new Error("Expected a BANK due record");
    const event = book.expectedExpenses.get(month.input.bank.find(row => row.claimId === key)!.source.original.sourceId)!.original;
    expect(() => createAuthoritativeState(archiveDraft(result.state, descriptor, { ...rows,
      [key]: { ...original, physicalClaimId: claimId("different same-dollar claim") } as MedicareRouteDueRecord }))).toThrow();
    for (const identity of ["generatedOccurrenceKeys", "recognitionIds", "postedTransactionIds"] as const) {
      const draft = archiveDraft(result.state, descriptor, rows);
      expect(() => createAuthoritativeState({ ...draft, identities: { ...draft.identities, [identity]: [] } })).toThrow();
    }
    const forged: MedicareRouteDueRecord = original.kind === "bank_paid"
      ? { version: original.version, kind: "bank_unfunded", monthKey: original.monthKey, eventAt: original.eventAt,
        claimId: original.claimId, expenseId: original.expenseId, physicalClaimId: original.physicalClaimId,
        occurrenceId: original.occurrenceId, recognition: event.recognition }
      : { version: original.version, kind: "bank_paid", monthKey: original.monthKey, eventAt: original.eventAt,
        claimId: original.claimId, expenseId: original.expenseId, physicalClaimId: original.physicalClaimId,
        occurrenceId: original.occurrenceId, recognitionTransactionId: original.recognition.id, settlementTransactionId: event.settlement.id };
    expect(() => createAuthoritativeState(archiveDraft(result.state, descriptor, { ...rows, [key]: forged }))).toThrow();
    expect(() => createAuthoritativeState(archiveDraft({ ...result.state, obligations: {} }, descriptor, rows))).toThrow();
    const bankAccount = result.state.accounts[bank()]!;
    expect(() => createAuthoritativeState(archiveDraft({ ...result.state, accounts: {
      ...result.state.accounts, [bank()]: { ...bankAccount, ownerId: person() },
    } }, descriptor, rows))).toThrow();
    const draft = archiveDraft(result.state, descriptor, rows);
    const claim = result.state.obligations[original.physicalClaimId]!;
    const dated = createAuthoritativeState({ ...result.state,
      obligations: { ...result.state.obligations, [claim.id]: { ...claim, dueAt: claim.recognizedAt } } });
    expect(() => createAuthoritativeState(archiveDraft(dated, descriptor, rows))).toThrow(/committed recognition, claim or occurrence/);
    refuseActualChange(restored, actualChange(dated, result.state), /committed recognition, claim or occurrence/);
    if (original.kind === "bank_paid") {
      expect(() => createAuthoritativeState({ ...draft, d2PostedTransactions: {} })).toThrow();
      expect(() => createAuthoritativeState({ ...draft, identities: { ...draft.identities, settlementIds: [] } })).toThrow();
    }
    const tampered: AuthoritativeCheckpointDelta = { ...change, records: { ...change.records,
      medicareRouteDueCoverage: { present: false, set: {}, remove: [key] } } };
    expect(() => restoreAuthoritativeCheckpointDelta(restored, tampered)).toThrow();
    expect(canonicalSerialize(restored)).toBe(before);
    expectExact(delta(restored, baseline), change);
  });

  it.each([["B/D", ssaBd, "1300", 2], ["no election", ssaNone, "1500", 0]] as const)(
    "qualifies an actual native SSA installment with %s", (_, month, net, count) => {
      const { descriptor, event, payment, result, rows } = runSsa(month);
      expect(payment.version).toBe("ssa-medicare-payment/v3");
      expectExact(payment.payable.grossPayable, money("1500"));
      expectExact(payment.netBank, money(net));
      expect(payment.requests).toHaveLength(count);
      expectExact(result.state.accounts[event.bankAccountId]!.cash, money("1000").plus(money(net)));
      const draft = archiveDraft(result.state, descriptor, rows);
      const archived = createAuthoritativeState(draft);
      observeMedicareRouteHistory(archived, observation);
      expect(() => createAuthoritativeState({ ...draft, d2PostedTransactions: {} })).toThrow();
      expect(() => createAuthoritativeState({ ...draft, identities: { ...draft.identities, settlementIds: [] } })).toThrow();
      const row = rows[event.paymentClaimId]!;
      expect(() => createAuthoritativeState(archiveDraft(result.state, descriptor,
        { ...rows, [event.paymentClaimId]: { ...row, eventAt: at("2026-06-16") } }))).toThrow();
      expect(() => createAuthoritativeState(archiveDraft(result.state, descriptor,
        { ...rows, [event.paymentClaimId]: { ...row, positivePartClaimIds: [claimId("foreign Part")] } as MedicareRouteDueRecord }))).toThrow();
      const copy = snapshotAuthoritativeCheckpoint(archived);
      const restored = restoreAuthoritativeCheckpointDelta(empty(), delta(copy, empty()));
      expect(equal(restored, archived)).toBe(true);
    });

  it("source-admits a raw prior before applying empty and append deltas", () => {
    const { month, descriptor, rows, raw, unchanged } = rawInventoryHistory();
    const { month: second, raw: nextRaw, append } = disjointInventoryAppend();
    const [id, row] = Object.entries(rows)[0]!;
    if (row.kind !== "inventory") throw new Error("Expected an inventory row");
    const forged = archiveDraft(empty(), descriptor, { [id]: { ...row, inventoryDigest: `sha256:${"0".repeat(64)}` } });
    validateMedicareRouteHistoryStructure(forged);
    refuseActualChange(forged, unchanged, /differs from its original/);
    refuseActualChange(forged, append, /differs from its original/);

    month.reset();
    const admitted = restoreAuthoritativeCheckpointDelta(raw, unchanged);
    expect(month.publishers.meter.route.reads).toBeGreaterThan(0);
    expect(equal(admitted, raw)).toBe(true);

    const ids = raw.identities.externalIdempotencyKeys;
    expect(ids).toHaveLength(2);
    const reordered = { ...raw, identities: { ...raw.identities, externalIdempotencyKeys: [...ids].reverse() } };
    const duplicate = { ...raw, identities: { ...raw.identities, externalIdempotencyKeys: [...ids, ids[0]!] } };
    const missing = { ...raw, identities: { ...raw.identities, externalIdempotencyKeys: ids.slice(1) } };
    const changed = { ...raw, identities: { ...raw.identities,
      externalIdempotencyKeys: [...missing.identities.externalIdempotencyKeys, idempotencyKey("test", "unrelated identity")].sort() } };
    for (const change of [unchanged, append]) {
      refuseActualChange(reordered, change, /fork changed prior Medicare actual facts/);
      refuseActualChange(duplicate, change, /Duplicate Medicare archive actual identity/);
      refuseActualChange(missing, change, /Missing or duplicate Medicare archive commitment/);
      refuseActualChange(changed, change, /Missing or duplicate Medicare archive commitment/);
    }
    expectExact(delta(admitted, raw), unchanged);

    month.reset();
    second.reset();
    const appendedFromRaw = restoreAuthoritativeCheckpointDelta(raw, append);
    expect(month.publishers.meter.route.reads).toBeGreaterThan(0);
    expect(second.publishers.meter.route.reads).toBeGreaterThan(0);
    expect(equal(appendedFromRaw, {
      ...raw,
      medicareRouteMonths: { ...raw.medicareRouteMonths, ...nextRaw.medicareRouteMonths },
      medicareRouteDueCoverage: { ...raw.medicareRouteDueCoverage, ...nextRaw.medicareRouteDueCoverage },
      identities: { ...raw.identities, externalIdempotencyKeys: [...ids, ...nextRaw.identities.externalIdempotencyKeys].sort() },
    })).toBe(true);
  });

  it("refuses a cold empty delta when the prior route inventory is withdrawn at release", () => {
    const { month, raw, unchanged } = rawInventoryHistory();
    month.reset();
    const admitted = restoreAuthoritativeCheckpointDelta(raw, unchanged);
    expect(equal(admitted, raw)).toBe(true);
    const fullReads = month.publishers.meter.route.reads;
    expect(fullReads).toBeGreaterThan(2);

    month.reset();
    month.publishers.controls.route = (inv, read) => read < fullReads ? inv : undefined;
    refuseActualChange(raw, unchanged);
    expect(month.publishers.meter.route.reads).toBe(fullReads);
  });

  it("refuses a cold append at the first read of an unavailable prior route inventory", () => {
    const { month, raw } = rawInventoryHistory();
    const { month: second, append } = disjointInventoryAppend();
    month.reset();
    second.reset();
    month.publishers.controls.route = () => undefined;
    refuseActualChange(raw, append);
    expect(month.publishers.meter.route.reads).toBe(1);
    expect(second.publishers.meter.route.reads).toBe(0);
  });

  it("extends private archive ancestry and independently reobserves it on release", () => {
    const { month, descriptor, rows, raw, unchanged } = rawInventoryHistory();
    const { month: second, append } = disjointInventoryAppend();
    const admitted = restoreAuthoritativeCheckpointDelta(raw, unchanged);
    const priorBytes = canonicalSerialize(admitted), appendBytes = canonicalSerialize(append);
    month.reset();
    second.reset();
    month.publishers.controls.route = () => undefined;
    const extended = restoreAuthoritativeCheckpointDelta(admitted, append);
    expect(month.publishers.meter.route.reads).toBe(0);
    expect(second.publishers.meter.route.reads).toBeGreaterThan(0);
    expect(extended.medicareRouteMonths?.[descriptor.monthKey]).toBe(admitted.medicareRouteMonths?.[descriptor.monthKey]);
    for (const id of Object.keys(rows)) expect(extended.medicareRouteDueCoverage?.[id]).toBe(admitted.medicareRouteDueCoverage?.[id]);
    expectExact(delta(extended, admitted), append);
    expect(canonicalSerialize(admitted)).toBe(priorBytes);
    expect(canonicalSerialize(append)).toBe(appendBytes);

    const extendedBytes = canonicalSerialize(extended);
    expectUnavailableRouteInventory(() => observeMedicareRouteHistory(extended, observation));
    expect(month.publishers.meter.route.reads).toBe(1);
    expect(canonicalSerialize(extended)).toBe(extendedBytes);

    delete month.publishers.controls.route;
    month.reset();
    second.reset();
    observeMedicareRouteHistory(extended, observation);
    expect(month.publishers.meter.route.reads).toBeGreaterThan(0);
    expect(second.publishers.meter.route.reads).toBeGreaterThan(0);
  });

  it("rejects changed sources and inexact inherited actual facts on a cold empty delta", () => {
    const { descriptor, rows, result } = runBank(partA, "1");
    const raw = archiveDraft(result.state, descriptor, rows);
    const unchanged = delta(raw, raw);
    const event = descriptor.bank[0]!;
    const claim = raw.obligations[event.physicalClaimId]!;
    const missing = { ...raw, identities: { ...raw.identities,
      recognitionIds: raw.identities.recognitionIds.filter(id => id !== claim.originatingRecognitionId) } };
    refuseActualChange(missing, unchanged, /committed recognition, claim or occurrence/);
    partA.reset();
    book.controls.expense = doc => ({ ...doc, original: { ...doc.original,
      witness: { ...doc.original.witness, source: { kind: "organization", id: "changed source" } } } });
    refuseActualChange(raw, unchanged, /Medicare|source/i);
    expect(partA.meter.expense.reads).toBeGreaterThan(0);
    delete book.controls.expense;
    expect(equal(restoreAuthoritativeCheckpointDelta(raw, unchanged), raw)).toBe(true);
  });

  it("preserves an admitted monetary prior across a disjoint append and reobserves it on release", () => {
    const { descriptor, rows, result } = runBank(partA, "1");
    const raw = archiveDraft(result.state, descriptor, rows);
    const prior = restoreAuthoritativeCheckpointDelta(raw, delta(raw, raw));
    const previous = canonicalSerialize(prior);
    const month = inventoryMonths[6]!;
    const prepared = prepare(month.input);
    const nextRaw = archiveDraft(result.state, prepared.descriptor, nonmonetaryRows(month, prepared));
    const nextMonth = createAuthoritativeState(nextRaw);
    const append = delta(nextMonth, result.state);
    const claim = result.state.obligations[descriptor.bank[0]!.physicalClaimId]!;
    expect(claim.traceRefs!.length).toBeGreaterThan(1);
    const reorderedTrace = { ...nextRaw, obligations: { ...nextRaw.obligations,
      [claim.id]: { ...claim, traceRefs: [...claim.traceRefs!].reverse() } } };
    refuseActualChange(reorderedTrace, delta(nextRaw, nextRaw), /fork changed prior Medicare actual facts/);
    partA.reset();
    month.reset();

    const extended = restoreAuthoritativeCheckpointDelta(prior, append);
    expect(month.publishers.meter.route.reads).toBeGreaterThan(0);
    expect(partA.publishers.meter.route.reads).toBe(0);
    expect(partA.meter.expense.reads).toBe(0);
    expect(extended.medicareRouteMonths?.[descriptor.monthKey]).toBe(prior.medicareRouteMonths?.[descriptor.monthKey]);
    for (const id of Object.keys(rows)) expect(extended.medicareRouteDueCoverage?.[id]).toBe(prior.medicareRouteDueCoverage?.[id]);
    expect(extended.obligations[descriptor.bank[0]!.physicalClaimId]).toBe(prior.obligations[descriptor.bank[0]!.physicalClaimId]);
    expectExact(delta(extended, prior), append);
    expect(canonicalSerialize(prior)).toBe(previous);

    observeMedicareRouteHistory(extended, observation);
    expect(partA.publishers.meter.route.reads).toBeGreaterThan(0);
    expect(partA.meter.expense.reads).toBeGreaterThan(0);
    expect(canonicalSerialize(prior)).toBe(previous);
  });

  it.each([["paid", "1000"], ["unfunded", "1"]])("rejects uncovered %s BANK writer evidence", (_, cash) => {
    const { descriptor, rows, result, runContext } = runBank(partA, cash);
    const legacy = result.state, unexecuted = nativeIrmaaFixture(1, cash).state;
    const missing = inventoryOnly(rows);
    const forged = archiveDraft(legacy, descriptor, missing);
    validateMedicareRouteHistoryStructure(forged);
    expect(() => createAuthoritativeState(forged)).toThrow(/lacks canonical due coverage/);
    const prefix = snapshotAuthoritativeCheckpoint(createAuthoritativeState(archiveDraft(unexecuted, descriptor, missing)));
    for (const committedThrough of [descriptor.bank[0]!.eventAt, runContext.simulationEnd]) {
      const context = { ...runContext, committedThrough };
      expect(() => assertMedicareRouteHistoryFrontier(forged, unexecuted, [descriptor], context)).toThrow(/lacks canonical due coverage/);
      expect(() => assertMedicareRouteHistoryFrontier(legacy, unexecuted, [descriptor], context)).toThrow(/lacks canonical due coverage/);
    }
    assertMedicareRouteHistoryFrontier(prefix, unexecuted, [descriptor], { ...runContext, committedThrough: descriptor.bank[0]!.eventAt });
    partA.reset();
    refuseActualChange(prefix, actualChange(legacy, unexecuted), /lacks canonical due coverage/);
    expect(partA.publishers.meter.route.reads).toBeGreaterThan(0);
    const admitted = createAuthoritativeState(archiveDraft(legacy, descriptor, rows));
    expect(equal(restoreAuthoritativeCheckpointDelta(prefix, delta(admitted, prefix)), admitted)).toBe(true);
  });

  it.each([["positive B/D", ssaBd], ["no deduction", ssaNone]] as const)("rejects uncovered SSA with %s", (_, month) => {
    const { descriptor, rows, result, opening, runContext, event, payment } = runSsa(month);
    const missing = inventoryOnly(rows);
    const raw = archiveDraft(result.state, descriptor, missing);
    expect(() => createAuthoritativeState(raw)).toThrow(/lacks canonical due coverage/);
    const prior = snapshotAuthoritativeCheckpoint(createAuthoritativeState(archiveDraft(opening, descriptor, missing)));
    assertMedicareRouteHistoryFrontier(prior, opening, [descriptor], { ...runContext, committedThrough: event.eventAt });
    for (const committedThrough of [event.eventAt, runContext.simulationEnd]) {
      const context = { ...runContext, committedThrough };
      expect(() => assertMedicareRouteHistoryFrontier(raw, opening, [descriptor], context)).toThrow(/lacks canonical due coverage/);
      expect(() => assertMedicareRouteHistoryFrontier(result.state, opening, [descriptor], context)).toThrow(/lacks canonical due coverage/);
    }
    refuseActualChange(prior, actualChange(result.state, opening), /lacks canonical due coverage/);
    const markers = [idempotencyKey("ssa-medicare:payment", payment.payable.paymentId)];
    for (const { terms } of payment.requests) {
      const { premium } = terms;
      markers.push(
        idempotencyKey("ssa-medicare:receipt", terms.receiptId),
        idempotencyKey("ssa-medicare:authorization", terms.authorizationId),
        idempotencyKey("ssa-medicare:premium", premium.evidenceId),
        idempotencyKey("ssa-medicare:part-month", JSON.stringify([premium.householdId, premium.beneficiaryId, premium.part, premium.periodStart])),
      );
    }
    const writerIds = result.state.identities;
    const orphans: Partial<AuthoritativeState["identities"]>[] = [
      { postedTransactionIds: [payment.transaction.id] },
      { recognitionIds: [payment.right.originatingRecognitionId] },
      { settlementIds: [payment.rightSettlementId] },
      ...payment.requests.flatMap(({ claim, draft }) => [
        { recognitionIds: [claim.originatingRecognitionId] },
        { settlementIds: [draft.id] },
      ]),
      ...markers.map(marker => ({ externalIdempotencyKeys: [marker] })),
    ];
    for (const identities of orphans) {
      for (const [kind, ids] of Object.entries(identities)) {
        expect(writerIds).toHaveProperty(kind, expect.arrayContaining([...ids]));
      }
      const orphan = createAuthoritativeState({ ...opening, identities: { ...opening.identities, ...identities } });
      const draft = archiveDraft(orphan, descriptor, missing);
      expect(() => createAuthoritativeState(draft)).toThrow(/lacks canonical due coverage/);
      refuseActualChange(draft, delta(draft, draft), /lacks canonical due coverage/);
      refuseActualChange(prior, actualChange(orphan, opening), /lacks canonical due coverage/);
    }
  });

  it.each([["paid", "1000"], ["unfunded", "1"]])("refuses a canonical SSA claim beside a %s BANK claim", (_, cash) => {
    const { descriptor, rows, result } = runBank(bd, cash);
    const { payment, result: ssa } = runSsa(ssaBd);
    expect(Object.keys(rows)).toEqual(expect.arrayContaining(payment.requests.map(request => request.claim.id)));
    const combined = combineStandaloneWriters(result.state, ssa.state);
    expectExact(combined.ssaMedicarePayments?.[payment.id], payment);
    expect(Object.keys(combined.obligations)).toHaveLength(Object.keys(result.state.obligations).length + Object.keys(ssa.state.obligations).length);
    const admitted = snapshotAuthoritativeCheckpoint(createAuthoritativeState(archiveDraft(result.state, descriptor, rows)));
    expect(() => createAuthoritativeState(archiveDraft(combined, descriptor, rows))).toThrow(/BANK Part also has a canonical SSA claim/);
    expect(() => createAuthoritativeState(archiveDraft(ssa.state, descriptor, inventoryOnly(rows)))).toThrow(/lacks canonical due coverage/);
    refuseActualChange(admitted, actualChange(combined, result.state), /BANK Part also has a canonical SSA claim/);

    const other = combineStandaloneWriters(result.state, runSsa(otherMember).result.state);
    const distinct = createAuthoritativeState(archiveDraft(other, descriptor, rows));
    expect(equal(restoreAuthoritativeCheckpointDelta(admitted, actualChange(other, result.state)), distinct)).toBe(true);
  });

  it("rejects orphan BANK occurrence and journal identities and foreign physical claim markers", () => {
    const { descriptor, rows, result } = runBank(partA, "1");
    const baseline = empty();
    const prefixRows = inventoryOnly(rows);
    const prefix = snapshotAuthoritativeCheckpoint(createAuthoritativeState(archiveDraft(baseline, descriptor, prefixRows)));
    const event = descriptor.bank[0]!, original = result.state.obligations[event.physicalClaimId]!;
    const orphanIdentities = [
      { generatedOccurrenceKeys: result.state.identities.generatedOccurrenceKeys },
      { recognitionIds: [original.originatingRecognitionId] },
      { settlementIds: [settlementId(event.eventId)] },
      { postedTransactionIds: result.state.identities.postedTransactionIds },
    ];
    for (const identities of orphanIdentities) {
      const legacy = createAuthoritativeState({ identities });
      expect(() => createAuthoritativeState(archiveDraft(legacy, descriptor, prefixRows))).toThrow(/lacks canonical due coverage/);
      refuseActualChange(prefix, actualChange(legacy, baseline), /lacks canonical due coverage/);
    }
    const renamed = { ...original, id: claimId("foreign physical expense"), originatingRecognitionId: recognitionId("foreign recognition") };
    const legacy = createAuthoritativeState({ liabilities: result.state.liabilities, obligations: { [renamed.id]: renamed } });
    expect(() => createAuthoritativeState(archiveDraft(legacy, descriptor, prefixRows))).toThrow(/lacks canonical due coverage/);
    refuseActualChange(prefix, actualChange(legacy, baseline), /lacks canonical due coverage/);

    const duplicate = createAuthoritativeState({ ...result.state, obligations: { ...result.state.obligations, [renamed.id]: renamed } });
    const admitted = snapshotAuthoritativeCheckpoint(createAuthoritativeState(archiveDraft(result.state, descriptor, rows)));
    expect(() => createAuthoritativeState(archiveDraft(duplicate, descriptor, rows))).toThrow(/exactly one committed physical claim/);
    refuseActualChange(admitted, actualChange(duplicate, result.state), /exactly one committed physical claim/);
  });

  it.each([["zero", "part_a"], ["excluded", "part_b"]] as const)(
    "requires actual claims and canonical identities to be absent for a %s Part", (_, part) => {
      const prepared = prepare(zero.input), { descriptor } = prepared;
      const rows = nonmonetaryRows(zero, prepared), prefixRows = inventoryOnly(rows);
      const bankWriter = runBank(partA, "1");
      const example = bankWriter.result.state.obligations[bankWriter.descriptor.bank[0]!.physicalClaimId]!;
      const baseline = createAuthoritativeState({ liabilities: bankWriter.result.state.liabilities });
      const archived = snapshotAuthoritativeCheckpoint(createAuthoritativeState(archiveDraft(baseline, descriptor, rows)));
      const prefix = snapshotAuthoritativeCheckpoint(createAuthoritativeState(archiveDraft(baseline, descriptor, prefixRows)));
      const { householdId, period } = descriptor.reference.query;
      const scope = [householdId, person(), part, period.start];
      const id = claimId(JSON.stringify(["medicare", ...scope]));
      const recognition = recognitionId(`medicare-recognition:${id}`), settlement = settlementId(`medicare-settlement:${id}`);
      const marker = idempotencyKey("ssa-medicare:part-month", JSON.stringify(scope));
      const canonical = { ...example, id, originatingRecognitionId: recognition, traceRefs: [] };
      const renamed = { ...example, id: claimId("renamed BANK claim"), originatingRecognitionId: recognitionId("renamed BANK recognition"),
        traceRefs: freezeTraceRefs([calculationTraceRef(calculationTraceId(`d2:medicare-bank-key:${id}`))])! };
      const additions: ((state: AuthoritativeState) => void)[] = [
        state => registerAuthoritativeIdentity(state.identities, "recognitionIds", recognition),
        state => registerAuthoritativeIdentity(state.identities, "settlementIds", settlement),
        state => registerAuthoritativeIdentity(state.identities, "externalIdempotencyKeys", marker),
        state => {
          state.obligations[id] = canonical;
          registerAuthoritativeIdentity(state.identities, "recognitionIds", recognition);
        },
        state => {
          state.obligations[renamed.id] = renamed;
          registerAuthoritativeIdentity(state.identities, "recognitionIds", renamed.originatingRecognitionId);
        },
      ];
      const conflict = /physical obligation|nonmonetary Medicare coverage/;
      for (const add of additions) {
        const legacy = createIndexedExecutionState(baseline);
        add(legacy);
        expect(() => createAuthoritativeState(archiveDraft(legacy, descriptor, rows))).toThrow(conflict);
        const candidate = cloneAuthoritativeState(archived);
        add(candidate);
        expect(() => validateMedicareRouteHistoryStructure(candidate)).toThrow(conflict);
        const change = actualChange(legacy, baseline);
        refuseActualChange(archived, change, conflict);
        refuseActualChange(prefix, change, conflict);
      }
      observeMedicareRouteHistory(archived, observation);
    });

  it("compares inherited configured descriptors before the temporal skip and rejects raw accessors", () => {
    const { descriptor, rows, result, runContext } = runBank(partA, "1000");
    const opening = createAuthoritativeState(archiveDraft(result.state, descriptor, rows));
    const conflicting = prepare(zero.input).descriptor;
    expect(conflicting.monthKey).toBe(descriptor.monthKey);
    const context = { ...runContext, simulationStart: at("2026-07-01"), committedThrough: at("2026-08-01") };
    assertMedicareRouteHistoryFrontier(opening, opening, [descriptor], context);
    expect(() => assertMedicareRouteHistoryFrontier(opening, opening, [conflicting], context)).toThrow(/conflicts with retained history/);
    expect(() => assertMedicareRouteHistoryFrontier(opening, opening, [descriptor, descriptor], context)).toThrow(/Duplicate/);
    const future = inventoryMonths[8]!;
    const futureDescriptor = prepare(future.input).descriptor;
    future.publishers.controls.route = () => undefined;
    future.reset();
    let invoked = false;
    const malformed = Object.defineProperty({ ...futureDescriptor }, "reference", { enumerable: true, get() {
      invoked = true;
      return futureDescriptor.reference;
    } });
    expect(() => assertMedicareRouteHistoryFrontier(opening, opening, [malformed], context)).toThrow(/own archive data/);
    expect(invoked).toBe(false);
    expect(() => assertMedicareRouteHistoryFrontier(opening, opening, [{ ...futureDescriptor, monthKey: "invalid" }], context)).toThrow(/canonical Medicare month address/);
    assertMedicareRouteHistoryFrontier(opening, opening, [descriptor, futureDescriptor], context);
    expect(future.publishers.meter.route.reads).toBe(0);
  });

  it("checks exact zero and exclusion rows, raw fields, and the configured committed prefix", () => {
    const prepared = prepare(zero.input), { descriptor } = prepared;
    const future = inventoryMonths[6]!;
    const futureDescriptor = prepare(future.input).descriptor;
    future.publishers.controls.route = () => undefined;
    future.reset();
    const rows = nonmonetaryRows(zero, prepared);
    const draft = archiveDraft(empty(), descriptor, rows);
    const archived = createAuthoritativeState(draft);
    expect(Object.keys(archived.obligations)).toEqual([]);
    expect(archived.identities.postedTransactionIds).toEqual([]);
    const context = { runId: descriptor.runId, scenarioId: descriptor.scenarioId, asOf: descriptor.reference.query.asOf,
      dataCutoff: descriptor.reference.query.dataCutoff, simulationStart: at("2026-06-01") };
    const complete = { ...context, committedThrough: at("2026-07-01") };
    assertMedicareRouteHistoryFrontier(archived, empty(), [descriptor, futureDescriptor], complete);
    expect(future.publishers.meter.route.reads).toBe(0);
    const partial = { ...context, committedThrough: at("2026-06-03") };
    const inventory = Object.fromEntries(Object.entries(rows).filter(([, row]) => row.kind === "inventory"));
    const prefix = createAuthoritativeState(archiveDraft(empty(), descriptor, inventory));
    assertMedicareRouteHistoryFrontier(prefix, empty(), [descriptor], partial);
    expect(() => assertMedicareRouteHistoryFrontier(prefix, empty(), [descriptor], complete)).toThrow(/Missing independently sourced due/);
    expect(() => assertMedicareRouteHistoryFrontier(empty(), empty(), [descriptor], complete)).toThrow(/Missing independently sourced due/);
    expect(() => assertMedicareRouteHistoryFrontier(archived, empty(), [descriptor], partial)).toThrow(/Future or unconfigured/);
    expect(() => assertMedicareRouteHistoryFrontier(archived, empty(), [], complete)).toThrow(/Future or unconfigured/);
    expect(() => createAuthoritativeState({ ...draft, medicareRouteMonths: {} })).toThrow();
    expect(() => createAuthoritativeState({ identities: draft.identities })).toThrow();
    expect(() => createAuthoritativeState({ ...draft, identities: { externalIdempotencyKeys: [] } })).toThrow();
    const [id, receipt] = Object.entries(inventory)[0]!;
    const accessor = Object.defineProperty({ ...receipt }, "eventAt", { enumerable: true, get: () => {
      throw new Error("Invoked untrusted archive getter");
    } });
    expect(() => createAuthoritativeState({ ...draft, medicareRouteDueCoverage: { ...rows, [id]: accessor } })).toThrow(/own archive data/);
    expect(() => createAuthoritativeState(archiveDraft(empty(), descriptor, { ...rows,
      [id]: { ...receipt, excluded: [] } as MedicareRouteDueRecord }))).toThrow(/differs from its original/);
    const late = { ...receipt, eventAt: at("2026-06-02") };
    expect(() => createAuthoritativeState(archiveDraft(empty(), descriptor, { ...rows, [id]: late }))).toThrow();
    const rewritten = { ...descriptor, eventPlanDigest: `sha256:${"0".repeat(64)}` };
    expect(() => createAuthoritativeState(archiveDraft(empty(), rewritten, rows))).toThrow();
    const physical = runBank(partA, "1000").result.state;
    expect(() => createAuthoritativeState(archiveDraft(physical, descriptor, rows))).toThrow(/physical obligation/);
    expect(Reflect.deleteProperty(archived, "medicareRouteMonths")).toBe(false);
    expect(() => Reflect.deleteProperty(archived.medicareRouteDueCoverage!, id)).toThrow(/archive-only/);
  });

  it("reobserves withdrawal, revoked permission and late source changes without mutating the archived state", () => {
    const { descriptor, rows, result } = runBank(partA, "1000");
    const archived = snapshotAuthoritativeCheckpoint(createAuthoritativeState(archiveDraft(result.state, descriptor, rows)));
    observeMedicareRouteHistory(archived, observation);
    const before = canonicalSerialize(archived);
    partA.reset();
    book.controls.bank = inv => inv.query.context.dataCutoff === observation.dataCutoff ? undefined : inv;
    expect(() => observeMedicareRouteHistory(archived, observation)).toThrow();
    delete book.controls.bank;
    book.controls.expense = doc => ({ ...doc, original: { ...doc.original,
      witness: { ...doc.original.witness, source: { kind: "organization", id: "same-dollar substitute" } } } });
    expect(() => observeMedicareRouteHistory(archived, observation)).toThrow();
    delete book.controls.expense;
    partA.publishers.controls.route = inv => inv.query.dataCutoff === observation.dataCutoff ? undefined : inv;
    expect(() => observeMedicareRouteHistory(archived, observation)).toThrow();
    delete partA.publishers.controls.route;
    partA.reset();
    book.controls.expense = (doc, count) => count < 5 ? doc : undefined;
    expect(() => observeMedicareRouteHistory(archived, observation)).toThrow();
    expect(canonicalSerialize(archived)).toBe(before);
  });

  it("refuses archive history at execution, the direct writer, and portable replay boundaries", () => {
    const { descriptor, rows, result } = runBank(partA, "1000");
    const archived = createAuthoritativeState(archiveDraft(result.state, descriptor, rows));
    const { kernel, context: runContext } = nativeIrmaaFixture(13, "1000");
    const summary = runHouseholdKernel({ kernel, runContext });
    const artifact = createPortableHouseholdReplayArtifact(summary, true);
    expectExact(restorePortableHouseholdReplayArtifact(artifact).periods, summary.periods);
    expectExact(restorePortableHouseholdReplayArtifact(JSON.parse(JSON.stringify(artifact))).periods, summary.periods);
    expect(() => createIndexedExecutionState(archived)).toThrow(/future execution mode/);
    expect(() => compileHouseholdKernel({ ...kernel.executable, reconciledOpeningState: archived }, runContext.simulationStart)).toThrow();
    expect(() => applyHouseholdExecutionOverlay(kernel, { reconciledOpeningState: archived })).toThrow();
    expect(() => applyAccountingTransactionAtomically(archived, result.periods[0]!.transactions[0]!)).toThrow(/future execution mode/);
    expect(() => createPortableHouseholdReplayArtifact({ ...summary, state: archived })).toThrow();
    expect(Object.keys(delta(summary.state, empty()).records)).not.toContain("medicareRouteMonths");
    for (const boundary of ["opening", "checkpoint", "terminal"] as const) {
      const wire = expandedWire(artifact.encoded);
      const target = boundary === "opening" ? wireField(wireField(wire, "executable"), "reconciledOpeningState")
        : boundary === "terminal" ? wireField(wireField(wire, "terminalDelta"), "records")
        : wireField(wireItems(wireField(wire, "checkpoints"))[0]!, "records");
      wireItems(target).push(["medicareRouteMonths", { kind: "record", value: [] }]);
      const encoded = JSON.stringify(wire);
      expect(() => restorePortableHouseholdReplayArtifact({ ...artifact, encoded,
        integrity: createInputFingerprint({ runContext, openingState: encoded }) })).toThrow();
    }
    // The cached wire is unchanged. Admission must still guard the live basis.
    Object.defineProperty(summary.state, "medicareRouteMonths", { configurable: true, value: archived.medicareRouteMonths });
    try {
      expect(() => restorePortableHouseholdReplayArtifact(artifact)).toThrow();
    } finally {
      Reflect.deleteProperty(summary.state, "medicareRouteMonths");
    }
  });

  it("shares append-only checkpoint roots with linear emitted history and constant reads per month at 1/12/24", () => {
    let prior = snapshotAuthoritativeCheckpoint(empty());
    let bytes = 0, records = 0;
    const sizes: { bytes: number; records: number }[] = [];
    for (const [index, month] of inventoryMonths.entries()) {
      const prepared = prepare(month.input), { descriptor } = prepared;
      const rows = nonmonetaryRows(month, prepared);
      const oneMonth = createAuthoritativeState(archiveDraft(empty(), descriptor, rows));
      const change = delta(oneMonth, empty());
      month.reset();
      const priorMonths = inventoryMonths.slice(0, index);
      const priorReads = priorMonths.map(old => old.publishers.meter.route.reads);
      const next = restoreAuthoritativeCheckpointDelta(prior, change);
      expect(month.publishers.meter.route.reads).toBeGreaterThan(0);
      expect(priorMonths.map(old => old.publishers.meter.route.reads)).toEqual(priorReads);
      expect(Object.values(prior.medicareRouteMonths ?? {}).every(old => next.medicareRouteMonths?.[old.monthKey] === old)).toBe(true);
      const append = delta(next, prior);
      expect(Object.keys(append.records.medicareRouteMonths!.set)).toEqual([descriptor.monthKey]);
      bytes += Buffer.byteLength(canonicalSerialize(append));
      records += Object.keys(append.records.medicareRouteMonths!.set).length + Object.keys(append.records.medicareRouteDueCoverage!.set).length;
      prior = next;
      if ([1, 12, 24].includes(index + 1)) sizes.push({ bytes, records });
    }
    expect(sizes.map(size => size.records)).toEqual([2, 24, 48]);
    expect(sizes[2]!.bytes / sizes[1]!.bytes).toBeLessThanOrEqual(2.1);
    for (const month of inventoryMonths) month.reset();
    observeMedicareRouteHistory(prior, observation);
    expect(new Set(inventoryMonths.map(month => month.publishers.meter.route.reads)).size).toBe(1);
    expect(inventoryMonths[0]!.publishers.meter.route.reads).toBeGreaterThan(0);
  });
});
