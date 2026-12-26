import { expect, it } from "vitest";
import { domainId } from "../../../../../src/identity/index.js";
import { compileHouseholdKernel, replayHouseholdForecastWindow, runHouseholdKernel } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../../src/simulation/r3/replayArtifact.js";
import { attachHelocServicing, registerHelocServicingSourcePorts, type HelocServiceDocument, type HelocBankDebit }
  from "../../../../../src/simulation/d2/integration/helocServicing/index.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../../src/simulation/run.js";
import { createAuthoritativeState } from "../../../../../src/state/index.js";
import { money, USD } from "../../../../../src/values/index.js";
import { documents, ids as previous } from "../../helocServicing/scenario.js";
import { uuid } from "../../medicareBank/scenario.js";
import { at, bytes, family, horizon, meter, start } from "./household.js";

const principalId = domainId("liability", uuid(8946)), chargeId = domainId("liability", uuid(8947));
const issuers = new Map<string, HelocServiceDocument>(), debits = new Map<string, HelocBankDebit>();
const work = meter(true);
let historyRowsRead = 0;
let consumedRows = 0;
let consumedRowBytes = 0;
const sizes = new WeakMap<object, number>();
registerHelocServicingSourcePorts({
  issuer: { read: id => {
    const original = issuers.get(id);
    if (!original) return work.read("legacyIssuer", original, []);
    work.read("legacyIssuer", original, [original]);
    const checkpoint = original.request.checkpoint;
    const history = checkpoint.history.slice();
    historyRowsRead += history.length;
    // Instrument the reply, keeping the immutable publisher book as the
    // independent measurement input. Count a row once per observed reply.
    checkpoint.history.forEach((row, index) => {
      let observed = false;
      Object.defineProperty(history, index, { enumerable: true, get() {
        if (!observed) {
          observed = true;
          const size = sizes.get(row) ?? bytes(row);
          sizes.set(row, size);
          consumedRows++;
          consumedRowBytes += size;
        }
        return row;
      } });
    });
    return { ...original, request: { ...original.request, checkpoint: { ...checkpoint, history } } };
  } },
  bank: { read: id => {
    const original = debits.get(id);
    return work.read("legacyBank", original, original ? [original] : []);
  } },
});

function scopedOriginal<T>(value: T, count: number): T {
  const replacements: readonly (readonly [string, string])[] = [
    [previous.household, family.household], [previous.person, family.retiree], [previous.bank, family.personal],
    [previous.principal, principalId], [previous.charges, chargeId], ["synthetic-line", `cedar-legacy-${count}`],
    ["month:", `cedar-legacy-${count}:`],
  ];
  const visit = (v: unknown): unknown => {
    if (typeof v === "string") return replacements.reduce((s, [from, to]) => s.replaceAll(from, to), v);
    if (Array.isArray(v)) return v.map(visit);
    if (v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype)
      return Object.fromEntries(Object.entries(v).map(([key, child]) => [key, visit(child)]));
    return v;
  };
  return visit(value) as T;
}

function legacyFixture(count: number) {
  const { periods, end } = horizon(count + 1);
  const runContext = createRunContext({ runId: runId(uuid(8950 + count)), scenarioId: scenarioId(family.scenario),
    asOf: at(end), dataCutoff: at(end), simulationStart: at(start), simulationEnd: at(end), baseCurrency: USD });
  const pairs = scopedOriginal(documents(count, true), count);
  const sourceIds = pairs.map(({ issuer, bank }) => {
    issuers.set(issuer.sourceId, issuer);
    debits.set(bank.id, bank);
    return issuer.sourceId;
  });
  const state = createAuthoritativeState({
    accounts: {
      [family.checking]: { id: family.checking, kind: "checking", ownerId: family.household, cash: money("421.19") },
      [family.personal]: { id: family.personal, kind: "checking", ownerId: family.retiree, cash: money("500") },
    },
    liabilities: { [principalId]: { id: principalId, balance: money("1000") },
      [chargeId]: { id: chargeId, balance: money("0") } },
  });
  const base = compileHouseholdKernel({ reconciledOpeningState: state, reconciledPrimitiveState: {},
    executionMonths: count + 1, scenarioIdentity: family.scenario, scenarioBindings: {} }, runContext.simulationStart);
  return { kernel: attachHelocServicing(base, { sourceIds }), pairs, periods, runContext, state };
}

it("posts the opted-in legacy HELOC originals through optimized execution and exposes the reference selection gap", () => {
  const { kernel, runContext, state } = legacyFixture(1);
  const independent = reference({ compiled: kernel.executable, runContext });
  expect(kernel.executable.participants).toContainEqual(expect.objectContaining({ portableCodec: "d2-heloc-servicing/v1" }));
  expect(independent.reachedThrough).toBe(runContext.simulationEnd);
  expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(state));
  expect(independent.periods.flatMap(period => period.transactions)).toEqual([]);
  expect(independent.state.d2SettlementReceipts).toBeUndefined();
  expect(independent.state.accounts[family.personal]?.cash).toEqual(money("500"));
  expect(independent.state.liabilities[principalId]?.balance).toEqual(money("1000"));

  const summary = runHouseholdKernel({ kernel, runContext });
  const detail = runHouseholdKernel({ kernel, runContext, resultTier: "detail" });
  expect(detail.reachedThrough, canonicalSerialize(detail.diagnostics)).toBe(runContext.simulationEnd);
  expect(canonicalSerialize(detail.state)).toBe(canonicalSerialize(summary.state));
  expect(detail.state.accounts[family.personal]?.cash).toEqual(money("489"));
  expect(detail.state.liabilities[principalId]?.balance).toEqual(money("990"));
  const paid = detail.periods.at(-1)!.transactions;
  expect(paid.find(tx => tx.type === "heloc_service")?.legs.find(leg => leg.type === "cash")?.amount).toEqual(money("11"));
  expect(paid.find(tx => tx.type === "heloc_interest")?.legs.find(leg => leg.type === "expense")?.amount).toEqual(money("1"));
}, 30_000);

it("accounts for legacy cumulative issuer history and bounds avoidable 1/12/24 service and archive work", () => {
  const measures = ([
    [1, 0, "489", "990", "1"], [12, 66, "368", "880", "12"], [24, 276, "236", "760", "24"],
  ] as const).map(([count, offeredRows, bank, principal, expense]) => {
    const { kernel, pairs, periods, runContext } = legacyFixture(count);
    work.reset();
    historyRowsRead = 0;
    consumedRows = 0;
    consumedRowBytes = 0;
    const summary = runHouseholdKernel({ kernel, runContext });
    expect(summary.reachedThrough, canonicalSerialize(summary.diagnostics)).toBe(runContext.simulationEnd);
    expect(summary.state.accounts[family.personal]?.cash).toEqual(money(bank));
    expect(summary.state.liabilities[principalId]?.balance).toEqual(money(principal));
    expect(summary.state.liabilities[chargeId]?.balance).toEqual(money("0"));
    expect(summary.periods.reduce((sum, p) => sum.plus(p.statements.expenses), money("0"))).toEqual(money(expense));
    expect(Object.values(summary.state.d2SettlementReceipts ?? {}).filter(r => r.kind === "heloc_phase_service")).toHaveLength(count);
    const baselineRowsRead = historyRowsRead;
    const baselineRowsConsumed = consumedRows;
    const baselineConsumedBytes = consumedRowBytes;
    const baseline = work.snapshot();
    expect(baseline.legacyIssuer?.uniqueBooks).toBe(count);
    expect(baseline.legacyBank?.uniqueBooks).toBe(count);
    const intrinsicRows = pairs.reduce((sum, pair) => sum + pair.issuer.request.checkpoint.history.length, 0);
    expect(intrinsicRows).toBe(offeredRows);
    expect(baselineRowsRead).toBeGreaterThanOrEqual(intrinsicRows);
    expect(baselineRowsRead).toBeLessThanOrEqual(14 * intrinsicRows);
    expect(baselineRowsConsumed).toBe(baselineRowsRead);
    const archive = createPortableHouseholdReplayArtifact(summary, true);
    work.reset();
    historyRowsRead = 0;
    consumedRows = 0;
    consumedRowBytes = 0;
    const cold = restorePortableHouseholdReplayArtifact(JSON.parse(JSON.stringify(archive)));
    const terminal = replayHouseholdForecastWindow(cold, periods.at(-1)!);
    expect(canonicalSerialize(terminal.state)).toBe(canonicalSerialize(summary.state));
    const coldWork = work.snapshot(), coldRowsRead = historyRowsRead;
    const result = { count, intrinsicRows, baselineRowsRead, baselineRowsConsumed, baselineConsumedBytes, coldRowsRead,
      coldRowsConsumed: consumedRows, coldConsumedBytes: consumedRowBytes, baseline, coldWork, archiveBytes: bytes(archive),
      claimBytes: bytes(summary.state.obligations), receiptBytes: bytes(summary.state.d2SettlementReceipts),
      postingBytes: bytes(summary.state.d2PostedTransactions) };
    console.info("Cedar HELOC source history and retention", result);
    return result;
  });
  const [, twelve, twentyFour] = measures;
  for (const key of ["archiveBytes", "claimBytes", "receiptBytes", "postingBytes"] as const)
    expect(twentyFour![key], key).toBeLessThanOrEqual(twelve![key] * 2.5);
  for (const phase of ["baseline", "coldWork"] as const) {
    for (const role of ["legacyBank", "legacyIssuer"] as const)
      expect(twentyFour![phase][role]!.reads, `${phase} ${role}`).toBeLessThanOrEqual(twelve![phase][role]!.reads * 2.5);
    expect(twentyFour![phase].legacyBank!.returnedBytes).toBeLessThanOrEqual(twelve![phase].legacyBank!.returnedBytes * 2.5);
  }
  // Legacy issuer originals intrinsically carry 66/276 earlier rows. The
  // repeated bytes above remain visible; archive growth has no such exception.
  expect(twentyFour!.baseline.legacyIssuer!.uniqueBookBytes).toBeGreaterThan(twelve!.baseline.legacyIssuer!.uniqueBookBytes);
}, 45_000);
