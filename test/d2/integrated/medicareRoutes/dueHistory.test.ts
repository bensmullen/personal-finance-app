import { afterEach, describe, expect, it } from "vitest";
import { claimId } from "../../../../src/semantics/identity.js";
import {
  applyAccountingTransactionAtomically, assertMedicareRouteHistoryFrontier, authoritativeCheckpointDelta,
  cloneAuthoritativeState, createAuthoritativeState, createIndexedExecutionState, materializeExecutionState,
  medicareRouteDueCommitmentKey, medicareRouteInventoryKey, medicareRouteMonthCommitmentKey,
  observeMedicareRouteHistory, restoreAuthoritativeCheckpointDelta, snapshotAuthoritativeCheckpoint,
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

afterEach(() => {
  for (const key of Object.keys(book.controls) as (keyof typeof book.controls)[]) delete book.controls[key];
  for (const month of [bd, partA, ssaBd, ssaNone, zero, ...inventoryMonths]) {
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
      ...Object.entries(rows).map(([key, record]) => medicareRouteDueCommitmentKey(key, record))] } };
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
    expect(recognition).toEqual(original.recognition);
    const proof = result.state.d2PostedTransactions?.[original.settlement.id];
    amounts.push(confirmation.obligation.memberObligation.amount.toString());
    const base = { version: "medicare-route-due/v1", monthKey: prepared.descriptor.monthKey,
      eventAt: recognition.date, claimId: claimId(address.claimId), expenseId: address.expenseId,
      physicalClaimId: claimId(original.claimId), occurrenceId: original.occurrenceId } as const;
    rows[address.claimId] = proof
      ? { ...base, kind: "bank_paid", recognitionTransactionId: recognition.id, settlementTransactionId: proof.transaction.id }
      : { ...base, kind: "bank_unfunded", recognition };
    expect(result.state.obligations[original.claimId]!.outstandingAmount)
      .toEqual(proof ? money("0") : confirmation.obligation.memberObligation);
  }
  return { ...prepared, rows, result, runContext, kernel, amounts };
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
    expect(result.state.accounts[bank()]!.cash).toEqual(money(closing));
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
    expect(delta(restored, baseline)).toEqual(change);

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
    if (original.kind === "bank_paid") {
      expect(() => createAuthoritativeState({ ...draft, d2PostedTransactions: {} })).toThrow();
      expect(() => createAuthoritativeState({ ...draft, identities: { ...draft.identities, settlementIds: [] } })).toThrow();
    }
    const tampered: AuthoritativeCheckpointDelta = { ...change, records: { ...change.records,
      medicareRouteDueCoverage: { present: false, set: {}, remove: [key] } } };
    expect(() => restoreAuthoritativeCheckpointDelta(restored, tampered)).toThrow();
    expect(canonicalSerialize(restored)).toBe(before);
    expect(delta(restored, baseline)).toEqual(change);
  });

  it.each([["B/D", ssaBd, "1300", 2], ["no election", ssaNone, "1500", 0]] as const)(
    "qualifies an actual native SSA installment with %s", (_, month, net, count) => {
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
      expect(payment?.version).toBe("ssa-medicare-payment/v3");
      expect(payment?.payable.grossPayable).toEqual(money("1500"));
      expect(payment?.netBank).toEqual(money(net));
      expect(payment?.requests).toHaveLength(count);
      expect(result.state.accounts[bankAccountId]!.cash).toEqual(money("1000").plus(money(net)));
      const rows = nonmonetaryRows(month, prepared);
      rows[event.paymentClaimId] = { version: "medicare-route-due/v1", kind: "ssa", eventAt, monthKey: descriptor.monthKey,
        paymentClaimId: claimId(event.paymentClaimId), paymentKey: payment!.id, transactionId: payment!.transaction.id,
        positivePartClaimIds: payment!.requests.map(request => request.claim.id).sort() };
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
    expect(restorePortableHouseholdReplayArtifact(artifact).periods).toEqual(summary.periods);
    expect(restorePortableHouseholdReplayArtifact(JSON.parse(JSON.stringify(artifact))).periods).toEqual(summary.periods);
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
      const priorMonth = inventoryMonths[index - 1];
      const priorReads = priorMonth?.publishers.meter.route.reads;
      const next = restoreAuthoritativeCheckpointDelta(prior, change);
      expect(month.publishers.meter.route.reads).toBeGreaterThan(0);
      expect(priorMonth?.publishers.meter.route.reads).toBe(priorReads);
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
