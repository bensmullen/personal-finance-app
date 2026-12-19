import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { applyAccountingTransactionAtomically, applyD2SettlementAtomically, cloneAuthoritativeState,
  applyFsaRestrictedStateEventAtomically, applyRestrictedFsaMedicalOriginalAtomically, authoritativeFsaRestrictedPlan, createAuthoritativeState, materializeExecutionState,
  requalifyD2SettlementReceiptHistory } from "../../../../src/state/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { domainId } from "../../../../src/identity/index.js";
import { money } from "../../../../src/values/index.js";
import { canonicalSerialize, createInputFingerprint } from "../../../../src/simulation/run.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel, replayHouseholdForecastWindow, type HouseholdKernelParticipant } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { attachFsaCash, createFsaCashParticipant, createRunBoundFsaCashParticipant, FsaCashIncomplete, fsaCashSourceFingerprint,
  fsaMedicalServiceDigest, registerFsaCashSourceProvider, registerFsaMedicalServiceIssuer, fsaCashInventoryDigest, registerFsaCashRunPublisher,
  verifyFsaCashExpenseIndependence, type FsaCashSource, type FsaCashInventory } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { comparePersonalHouseholdScenarios, compileHouseholdKernelForRun, observeHouseholdReadModelSources,
  restoreHouseholdForecastEvidence, runPersonalHouseholdForecast } from "../../../../src/application/householdProjection.js";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";
import { inspectMonthlyMoney } from "../../../../src/application/monthlyMoney.js";
import type { JsonValue, PortableModelEnvelope } from "../../../../src/model/modelVersion.js";
import { sha256 } from "../../../../src/rules/tax/t1b/contentIdentity.js";
import { originalRegistration, originalTransaction, qualifyFsaCashSource, type FsaMedicalServiceOriginal } from "../../../../src/simulation/d2/integration/fsaCash/source.js";
import { evaluateFsa, fsaScopeId, type FsaPlan, type FsaReceipt, type FsaRequest, type FsaPriorCarryover } from "../../../../src/simulation/d2/health/fsa/index.js";
import { bindFsaYearChain, fsaYearChainFingerprint, type FsaYearChainRequest } from "../../../../src/simulation/d2/health/fsa/yearChain/index.js";
import { registerFsaYearChainOriginalProvider, type FsaYearOriginal, type FsaYearOriginalRoles, type FsaYearOriginalRole } from
  "../../../../src/simulation/d2/health/fsa/yearChain/originalBinding/index.js";
import { at, evidence, fixture, historicalCashRun, historicalRestrictedCashRun, ids, input, legacyParticipant, provenance, selectedNoElectionRun, source } from "./scenario.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { forecastTransportCounters } from "../../../../src/application/performance.js";
import type { ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";
import { compactFsaCatalogDigest, compactFsaOriginalDigest, compactFsaPrefix, registerCompactFsaRestrictedPublisher,
  fsaRestrictedOriginalDigest, registerFsaRestrictedOriginalPublisher, type CompactFsaOriginal,
  type FsaRestrictedOriginal } from "../../../../src/simulation/d2/integration/healthShared/originals.js";
import type { FsaEventReference } from "../../../../src/simulation/d2/integration/healthShared/contracts.js";

// The real adapter re-evaluates these raw fixed synthetic sources. No shared receipt mock authority.
const store = new Map<string, FsaCashSource>();
registerFsaCashSourceProvider({ lookup: id => store.get(id) });
const invoices = new Map<string, FsaMedicalServiceOriginal>();
registerFsaMedicalServiceIssuer(source().original.payeeId, id => invoices.get(id));
const inventory = new Map<string, FsaCashInventory>();
registerFsaCashRunPublisher("synthetic-fsa-inventory", {
  readInventory: id => inventory.get(id),
  readFrontier: id => {
    const original = inventory.get(id);
    return original && { sourceId: original.sourceId, revision: original.revision, scope: original.scope,
      status: original.status, digest: fsaCashInventoryDigest(original) };
  },
});
beforeEach(() => { store.clear(); invoices.clear(); inventory.clear(); });
const admit = (s: FsaCashSource) => { store.set(s.sourceId, s); return s; };
function authoredCashRun(s: FsaCashSource) {
  const run = historicalCashRun(s);
  inventory.set(run.published.sourceId, run.published);
  return run;
}
const execute = (s = admit(source()), f = fixture()) => runHouseholdKernel({ kernel: attachFsaCash(f.kernel, input(s)), runContext: f.context, resultTier: "detail" });
const receipt = (s: FsaCashSource, patch: Partial<FsaReceipt>): FsaCashSource => {
  const request = { ...s.request, receipts: [{ ...s.request.receipts[0]!, ...patch }] };
  return { ...s, request, provenance: provenance(request) };
};
const reject = (s: FsaCashSource, f = fixture()) => {
  admit(s); const before = canonicalSerialize(f.state), out = execute(s, f);
  expect(out.periods.length).toBeLessThan(2);
  expect(out.status).toBe("incomplete");
  expect(out.diagnostics.some(d => d.severity === "error")).toBe(true);
  expect(canonicalSerialize(f.state)).toBe(before);
  // A rejected reimbursement never creates a settled receipt, even when an
  // independently valid medical payment was already committed in an earlier
  // successful period. A failed *period* rolls back; prior periods do not.
  expect(Object.keys(out.state.d2SettlementReceipts ?? {}).sort())
    .toEqual(Object.keys(f.state.d2SettlementReceipts ?? {}).sort());
  const succeeded = out.periods.flatMap(p => p.transactions);
  expect(succeeded.every(tx => tx.type === "fsa_medical_expense_payment")).toBe(true);
  expect(Object.keys(out.state.d2PostedTransactions ?? {}).sort()).toEqual(
    [...new Set([...Object.keys(f.state.d2PostedTransactions ?? {}), ...succeeded.map(tx => tx.id)])].sort());
  for (const tx of succeeded) {
    expect(out.state.d2PostedTransactions?.[tx.id]?.transaction).toEqual(tx);
    expect(out.state.d2PostedTransactions?.[tx.id]?.registration.role).toBe("original");
  }
  const expectedBank = succeeded.reduce((cash, tx) => {
    const leg = tx.legs.find(l => l.type === "cash" && l.accountId === ids.bank);
    expect(leg?.posting).toBe("credit");
    return cash.minus(leg!.amount);
  }, f.state.accounts[ids.bank]!.cash);
  expect(out.state.accounts[ids.bank]!.cash.equals(expectedBank)).toBe(true);
  return out;
};

describe("#202 independently source-qualified FSA physical cash", () => {
  const historicalWorkerGrowth = new Map<number, Record<string, number>>();
  it.each([1, 12, 24])("reconstructs the historical restricted cash cohort over %s months", months => {
    const f = historicalRestrictedCashRun(months);
    admit(f.raw);
    invoices.set(f.invoice.invoiceId, f.invoice);
    registerFsaRestrictedOriginalPublisher({ publisherId: f.publisherId, readActive: query => {
      const original = [f.opening, f.reimbursement, f.close].find(row => row.eventId === query.eventId);
      return original && { original, completeThrough: f.context.dataCutoff };
    } });
    registerFsaCashRunPublisher(f.selectionPublisher, {
      readInventory: id => id === f.inventory.sourceId ? f.inventory : undefined,
      readFrontier: id => id === f.inventory.sourceId ? { sourceId: id, revision: f.inventory.revision,
        scope: f.inventory.scope, status: f.inventory.status, digest: fsaCashInventoryDigest(f.inventory) } : undefined,
    });
    const compiled = compileHouseholdKernelForRun(f.model, f.request.compiler, f.context);
    if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
    const kernel = compiled.value.kernel;
    const detail = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
    const independent = runReference({ compiled: kernel.executable, runContext: f.context });
    for (const result of [detail, independent]) {
      expect(result.reachedThrough, JSON.stringify(result.diagnostics)).toBe(f.context.simulationEnd);
      expect(result.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
      expect(authoritativeFsaRestrictedPlan(result.state, f.scope)?.balance).toMatchObject({
        currentRemaining: money(months === 24 ? "0" : "800"), employeeFunded: money("0"), employerFunded: money("0"),
      });
      const transactions = result.periods.flatMap(period => period.transactions);
      expect(transactions.map(tx => tx.type)).toEqual(["fsa_medical_expense_payment", "fsa_expense_reimbursement"]);
      expect(transactions[0]!.legs.find(leg => leg.type === "cash")).toMatchObject({ posting: "credit", amount: money("200") });
      expect(transactions[1]!.legs.find(leg => leg.type === "cash")).toMatchObject({ posting: "debit", amount: money("200") });
      expect(Object.values(result.state.d2SettlementReceipts ?? {})).toMatchObject([{ amount: money("200") }]);
    }
    expect(canonicalSerialize(detail.state)).toBe(canonicalSerialize(independent.state));
    const application = runPersonalHouseholdForecast(f.model, f.request);
    if (application.status === "unavailable") throw new Error(application.message);
    const point = application.points.at(-1)!;
    const address = point.traceRefs.find(row => row.replayArtifact !== undefined)?.replayArtifact as { basis: unknown };
    const restored = restoreHouseholdForecastEvidence(structuredClone(address.basis), f.model);
    for (const period of [detail.periods[Math.min(1, months - 1)]!, detail.periods.at(-1)!]) {
      const replayed = replayHouseholdForecastWindow(restored, period.period);
      expect(replayed.periods).toEqual([period]);
      expect(authoritativeFsaRestrictedPlan(replayed.state, f.scope)?.balance.currentRemaining).toEqual(money(months === 24 && period.period.start === detail.periods.at(-1)!.period.start ? "0" : "800"));
    }
    store.delete(f.raw.sourceId);
    expect(() => restoreHouseholdForecastEvidence(structuredClone(address.basis), f.model)).toThrow();
  });

  it.each([{ months: 1, mode: "available" }, { months: 12, mode: "available" }, { months: 24, mode: "available" },
    ...["missing", "missing_plan", "missing_invoice", "original_changed", "late_revoked", "late_original_changed", "late_changed"].map(mode => ({ months: 2, mode }))])(
    "qualifies the historical restricted cash cohort in a fresh $months-month worker ($mode)", ({ months, mode }) => {
      const { model, request } = historicalRestrictedCashRun(months);
      const message: ForecastWorkerRequest = { operation: "baseline_forecast", requestId: 1, model, request,
        fingerprint: calculationFingerprint("baseline_forecast", model, request),
        performanceContext: { runId: request.runIdentity, dataClassification: "synthetic", modelCounts: {}, executionLocation: "browser_worker", cacheState: "miss" } };
      const dir = mkdtempSync(join(tmpdir(), "pfm-restricted-health-worker-"));
      try {
        const payload = join(dir, "payload.json");
        writeFileSync(payload, JSON.stringify({ message }));
        const worker = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
          fileURLToPath(new URL("./portableWorker.ts", import.meta.url))], {
          encoding: "utf8", env: { ...process.env, PFM_FSA_CASH_PAYLOAD: payload, PFM_FSA_CASH_SOURCE: mode, PFM_FSA_RESTRICTED_MONTHS: String(months) },
        });
        expect(worker.error).toBeUndefined();
        expect(worker.status, worker.stderr).toBe(0);
        const result = JSON.parse(worker.stdout);
        if (mode === "available") {
          expect(result).toMatchObject({ cash: months === 1 ? ["1500"] : ["1300", ...Array(months - 1).fill("1500")],
            selected: "result", cashChange: months === 1 ? "0" : "200", income: "0",
            monthlyHealth: { medicalPaid: months === 1 ? "200" : "0", medicalReimbursed: "200" },
            restrictedProof: { remaining: "800", journal: ["fsa_expense_reimbursement", "fsa_medical_expense_payment"], receiptCount: 1 } });
          console.info("Historical restricted worker measurements", JSON.stringify({ months, ...result.measurements }));
          historicalWorkerGrowth.set(months, result.measurements);
        } else if (mode.startsWith("late_")) expect(result.selected).toBe("error");
        else expect(result.rejected).toBe(true);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  it("bounds the historical restricted cash worker transport across doubling", () => {
    expect([...historicalWorkerGrowth.keys()]).toEqual([1, 12, 24]);
    for (const field of ["baselineRequestBytes", "baselineResponseBytes", "monthlyResponseBytes", "replayProofBytes"])
      expect(historicalWorkerGrowth.get(24)![field]!, field).toBeLessThanOrEqual(historicalWorkerGrowth.get(12)![field]! * 2.5);
  });
  it("opens the independently published compact plan through a normal twelve-month forward run", () => {
    const { model, context, request, inventory: noElection } = selectedNoElectionRun(12);
    const raw = source();
    const { plan: originalPlan, ...history } = raw.request;
    const plan = { ...originalPlan, annualElection: money("1000") };
    const scope = { householdId: plan.householdId, personId: plan.personId, employerId: plan.employerId,
      planId: plan.planId, planYearId: plan.planYearId };
    const openAt = context.simulationStart;
    const publisherId = "forward-compact-opening";
    const opening: CompactFsaOriginal = { catalogId: "elected-plan-2026", catalogDigest: compactFsaCatalogDigest(plan),
      predecessor: null, paidAt: null, original: { kind: "open", eventId: "election-opening", revisionId: "1", status: "active",
        effectiveAt: openAt, publishedAt: openAt, knownAt: openAt,
        request: { ...history, receipts: [], evaluatedAt: civilDate("2026-01-01"), historyThrough: civilDate("2026-01-01") } } };
    let current = opening;
    registerCompactFsaRestrictedPublisher({ publisherId,
      readEvent: query => query.eventId === opening.original.eventId ? { completeThrough: context.dataCutoff, event: current } : undefined,
      readCatalog: query => query.catalogId === opening.catalogId ? { completeThrough: context.dataCutoff, plan } : undefined,
      readFrontier: query => query.eventId === opening.original.eventId ? { completeThrough: context.dataCutoff,
        prefix: compactFsaPrefix(publisherId, scope, current, null), predecessor: null, eventDigest: compactFsaOriginalDigest(current) } : undefined,
    });
    const reference: FsaEventReference = { version: "fsa-restricted-original/v2", publisherId, scope,
      eventId: opening.original.eventId, digest: compactFsaPrefix(publisherId, scope, opening, null).digest };
    const selected: FsaCashInventory = { ...noElection, sourceId: "forward-elected-plan", stateEvents: [{ reference, at: openAt }],
      memberSelections: [{ personId: ids.person, status: "elected", plans: [scope] }, { personId: ids.other, status: "no_election" }] };
    inventory.set(selected.sourceId, selected);
    const configured = { ...request, compiler: { ...request.compiler, fsaCashSource: { ...request.compiler.fsaCashSource!,
      publisherId: "synthetic-fsa-inventory", sourceId: selected.sourceId, digest: fsaCashInventoryDigest(selected) } } };
    const compiled = compileHouseholdKernelForRun(model, configured.compiler, context);
    if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
    const { kernel } = compiled.value;
    const detail = runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" });
    const referenceResult = runReference({ compiled: kernel.executable, runContext: context });
    for (const result of [detail, referenceResult]) {
      expect(result.reachedThrough).toBe(context.simulationEnd);
      expect(result.outputCapabilities).toMatchObject({ fsaCashSettlement: { status: "incomplete" } });
      expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "FSA_FUTURE_CASH_UNOBSERVED" })]));
      expect(result.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
      expect(authoritativeFsaRestrictedPlan(result.state, scope)?.balance).toMatchObject({ currentRemaining: money("1000"),
        employeeFunded: money("0"), employerFunded: money("0") });
      expect(result.periods.flatMap(period => period.transactions)).toEqual([]);
    }
    const application = runPersonalHouseholdForecast(model, configured);
    if (application.status === "unavailable") throw new Error(application.message);
    expect(application.points.map(point => point.cash.amount)).toEqual(Array(12).fill("1500"));
    const address = application.points.at(-1)!.traceRefs.find(row => row.replayArtifact !== undefined)?.replayArtifact as { basis: unknown };
    const portable = structuredClone(address.basis);
    const restored = restoreHouseholdForecastEvidence(portable, model);
    const last = detail.periods.at(-1)!.period;
    expect(authoritativeFsaRestrictedPlan(replayHouseholdForecastWindow(restored, last).state, scope)?.balance.currentRemaining).toEqual(money("1000"));
    current = { ...opening, original: { ...opening.original, status: "withdrawn" } };
    expect(() => replayHouseholdForecastWindow(restored, last)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(portable, model)).toThrow();
    const delayedAt = instant("2026-02-01T00:00:00.000Z");
    if (opening.original.kind !== "open") throw new Error("Expected independently published opening original");
    current = { ...opening, original: { ...opening.original, effectiveAt: delayedAt,
      request: { ...history, receipts: [], evaluatedAt: civilDate("2026-02-01"), historyThrough: civilDate("2026-02-01") } } };
    const delayed = { ...selected, stateEvents: [{ at: delayedAt, reference: { ...reference,
      digest: compactFsaPrefix(publisherId, scope, current, null).digest } }] };
    inventory.set(selected.sourceId, delayed);
    const failed = compileHouseholdKernelForRun(model, { ...configured.compiler, fsaCashSource: { ...configured.compiler.fsaCashSource,
      digest: fsaCashInventoryDigest(delayed) } }, context);
    expect(failed).toMatchObject({ status: "invalid_model", diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: "FSA_RESTRICTED_HISTORY_NOT_ADMITTED" }),
    ]) });
  });

  it("preserves the independently selected forward opening at 1, 12 and 24 months with bounded transport", () => {
    let current: FsaCashInventory | undefined;
    let reads = 0, frontierReads = 0;
    registerFsaCashRunPublisher("synthetic-normal-worker-inventory", {
      readInventory: id => { reads++; return current?.sourceId === id ? current : undefined; },
      readFrontier: id => {
        frontierReads++;
        return current?.sourceId === id ? { sourceId: id, revision: current.revision, status: current.status,
          scope: current.scope, digest: fsaCashInventoryDigest(current) } : undefined;
      },
    });
    const sizes = [1, 12, 24].map(months => {
      const { model, context, request, inventory } = selectedNoElectionRun(months);
      current = inventory;
      reads = 0; frontierReads = 0;
      const compiled = compileHouseholdKernelForRun(model, request.compiler, context);
      if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
      const { kernel } = compiled.value;
      const detail = runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" });
      const reference = runReference({ compiled: kernel.executable, runContext: context });
      for (const result of [detail, reference]) {
        expect(result.reachedThrough).toBe(context.simulationEnd);
        expect(result.periods).toHaveLength(months);
        expect(result.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
        expect(result.periods.flatMap(period => period.transactions)).toEqual([]);
        expect(result.diagnostics.every(row => row.severity !== "error")).toBe(true);
      }
      const application = runPersonalHouseholdForecast(model, request);
      if (application.status === "unavailable") throw new Error(application.message);
      expect(application.reachedThrough).toBe(context.simulationEnd);
      expect(application.points.map(point => point.cash.amount)).toEqual(Array(months).fill("1500"));
      const address = application.points.at(-1)!.traceRefs.find(row => row.replayArtifact !== undefined)?.replayArtifact as { basis: unknown };
      const restored = restoreHouseholdForecastEvidence(structuredClone(address.basis), model);
      const replay = replayHouseholdForecastWindow(restored, detail.periods.at(-1)!.period);
      expect(replay.periods).toEqual(detail.periods.slice(-1));
      expect(replay.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
      const transport = forecastTransportCounters(application);
      expect(transport.sharedReplayProofCount).toBe(1);
      return { reads, frontierReads, requestBytes: JSON.stringify(request).length,
        transportBytes: transport.portableSectionsBytesAfter!, proofBytes: transport.replayProofBytes! };
    });
    const [, twelve, twentyFour] = sizes;
    expect(twentyFour!.requestBytes).toBeLessThanOrEqual(twelve!.requestBytes * 1.1);
    for (const field of ["reads", "frontierReads", "transportBytes", "proofBytes"] as const)
      expect(twentyFour![field], JSON.stringify(sizes)).toBeLessThanOrEqual(twelve![field] * 2.5);
  });

  it.each(["available", "late_original_changed", "late_changed"])("releases historical cash-only monthly evidence in a fresh worker (%s)", mode => {
    const { model, request } = historicalCashRun();
    const message: ForecastWorkerRequest = { operation: "baseline_forecast", requestId: 1, model, request,
      fingerprint: calculationFingerprint("baseline_forecast", model, request),
      performanceContext: { runId: request.runIdentity, dataClassification: "synthetic", modelCounts: {},
        executionLocation: "browser_worker", cacheState: "miss" } };
    const dir = mkdtempSync(join(tmpdir(), "pfm-historical-health-worker-"));
    try {
      const payload = join(dir, "payload.json");
      writeFileSync(payload, JSON.stringify({ message, fixture: "historical_cash" }));
      const worker = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("./portableWorker.ts", import.meta.url))], {
        encoding: "utf8", env: { ...process.env, PFM_FSA_CASH_PAYLOAD: payload, PFM_FSA_CASH_SOURCE: mode },
      });
      expect(worker.error).toBeUndefined();
      expect(worker.status, worker.stderr).toBe(0);
      expect(JSON.parse(worker.stdout)).toEqual(mode === "available"
        ? { cash: ["500", "1500"], selected: "result", cashChange: "1000", income: "0" }
        : { cash: ["500", "1500"], selected: "error" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ...["available", "missing", "unregistered", "late_revoked", "late_changed", "transient_revocation"]
      .map(mode => ({ months: 2, mode })),
    ...[1, 12, 24].map(months => ({ months, mode: "available" })),
  ])("qualifies the fresh worker's $months-month no-election selection ($mode)", ({ months, mode }) => {
    const { model, request } = selectedNoElectionRun(months);
    const message: ForecastWorkerRequest = { operation: "baseline_forecast", requestId: 1, model, request,
      fingerprint: calculationFingerprint("baseline_forecast", model, request),
      performanceContext: { runId: request.runIdentity, dataClassification: "synthetic", modelCounts: {},
        executionLocation: "browser_worker", cacheState: "miss" } };
    const dir = mkdtempSync(join(tmpdir(), "pfm-selected-health-worker-"));
    try {
      const payload = join(dir, "payload.json");
      writeFileSync(payload, JSON.stringify({ message, months }));
      const worker = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("./portableWorker.ts", import.meta.url))], {
        encoding: "utf8", env: { ...process.env, PFM_FSA_CASH_PAYLOAD: payload, PFM_FSA_CASH_SOURCE: mode },
      });
      expect(worker.error).toBeUndefined();
      expect(worker.status, worker.stderr).toBe(0);
      const cash = Array(months).fill("1500");
      expect(JSON.parse(worker.stdout)).toEqual(mode === "available" ? { cash, selected: "result", cashChange: "0", income: "0" }
        : ["late_revoked", "late_changed", "transient_revocation"].includes(mode) ? { cash, selected: "error" } : { rejected: true });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("retains full entitlement for a sourced unpaid denial until actual forfeiture", () => {
    const { state, context } = fixture();
    const raw = source("denied-unpaid"), row = raw.request.receipts[0]!;
    if (!row.decision) throw new Error("Expected independent adjudication");
    const denial: FsaReceipt = { ...row, payment: { status: "unpaid" },
      decision: { ...row.decision, kind: "denied", eligibleAmount: money("0") }, reimbursement: { status: "not_adjudicated" } };
    const openAt = raw.original.paidAt;
    const open: FsaRestrictedOriginal = { kind: "open", eventId: "denial-open", revisionId: "1", status: "active",
      effectiveAt: openAt, publishedAt: openAt, knownAt: openAt,
      request: { ...raw.request, evaluatedAt: civilDate("2026-01-10"), historyThrough: civilDate("2026-01-10"), receipts: [denial] } };
    const closeAt = at("2027-04-01");
    const close: FsaRestrictedOriginal = { kind: "close_no_transfer", eventId: "denial-close", revisionId: "1", status: "active",
      effectiveAt: closeAt, publishedAt: closeAt, knownAt: closeAt,
      request: { ...raw.request, evaluatedAt: civilDate("2027-04-01"), historyThrough: civilDate("2027-04-01"), receipts: [denial] } };
    const publisherId = "439-denied-unpaid";
    const originals = new Map<string, FsaRestrictedOriginal>([[open.eventId, open], [close.eventId, close]]);
    registerFsaRestrictedOriginalPublisher({ publisherId, readActive: query => {
      const original = originals.get(query.eventId);
      return original && { original, completeThrough: context.dataCutoff };
    } });
    const { householdId, personId, employerId, planId, planYearId } = raw.original;
    const commit = (original: FsaRestrictedOriginal) => applyFsaRestrictedStateEventAtomically(state, {
      version: "fsa-restricted-original/v1", publisherId, eventId: original.eventId, digest: fsaRestrictedOriginalDigest(original),
      scope: { householdId, personId, employerId, planId, planYearId },
    }, { ...context, eventAt: original.effectiveAt });
    expect(commit(open).balance.currentRemaining).toEqual(money("2000"));
    expect(authoritativeFsaRestrictedPlan(state, raw.original)?.reservations.current).toEqual(money("0"));
    expect(commit(close).effect).toMatchObject({ kind: "close", forfeiture: money("2000"), transfer: null });
    expect(state.accounts[ids.bank]?.cash).toEqual(money("1500"));
    expect(Object.keys(state.d2PostedTransactions ?? {})).toHaveLength(0);
  });

  it("holds an exact pending lot without a BANK payment and consumes it once after actual funding", () => {
    const { state, context } = fixture();
    const raw = source("pending-lot");
    const claim = raw.request.receipts[0]!;
    if (claim.reimbursement?.status !== "settled" || !claim.decision) throw new Error("Expected approved original");
    const approved = civilDate("2026-01-09");
    const approvedAt = at(approved);
    const paidClaim: FsaReceipt = { ...claim, incurredAt: approved, submittedAt: approved,
      decision: { ...claim.decision, decidedAt: approved }, reimbursement: { ...claim.reimbursement, adjudicatedAt: approved } };
    const pending: FsaReceipt = { ...paidClaim, payment: { status: "unpaid" }, reimbursement: {
      ...claim.reimbursement, adjudicatedAt: approved, status: "pending", settlementId: null, settledAt: null,
    } };
    const opening: FsaRestrictedOriginal = { kind: "open", eventId: "pending-opening", revisionId: "1", status: "active",
      effectiveAt: approvedAt, publishedAt: approvedAt, knownAt: approvedAt, request: { ...raw.request,
        evaluatedAt: approved, historyThrough: approved, receipts: [pending] } };
    const docs = new Map<string, FsaRestrictedOriginal>([[opening.eventId, opening]]);
    const publisherId = "439-pending-lot";
    registerFsaRestrictedOriginalPublisher({ publisherId, readActive: query => {
      const original = docs.get(query.eventId);
      return original && { original, completeThrough: query.context.dataCutoff };
    } });
    const { householdId, personId, employerId, planId, planYearId } = raw.original;
    const reference = (doc: FsaRestrictedOriginal): FsaEventReference => ({ version: "fsa-restricted-original/v1", publisherId,
      eventId: doc.eventId, digest: fsaRestrictedOriginalDigest(doc), scope: { householdId, personId, employerId, planId, planYearId } });
    applyFsaRestrictedStateEventAtomically(state, reference(opening), { ...context, eventAt: approvedAt });
    expect(authoritativeFsaRestrictedPlan(state, raw.original)).toMatchObject({
      balance: { currentRemaining: money("2000") }, reservations: { current: money("1000"), prior: money("0") },
      unreserved: { current: money("1000") },
    });
    expect(state.accounts[ids.bank]?.cash).toEqual(money("1500"));
    expect(Object.keys(state.d2PostedTransactions ?? {})).toHaveLength(0);
    const closeAt = at("2027-04-01");
    const close: FsaRestrictedOriginal = { kind: "close_no_transfer", eventId: "omitted-pending", revisionId: "1", status: "active",
      effectiveAt: closeAt, publishedAt: closeAt, knownAt: closeAt, request: { ...raw.request, receipts: [],
        evaluatedAt: civilDate("2027-04-01"), historyThrough: civilDate("2027-04-01") } };
    docs.set(close.eventId, close);
    const reserved = canonicalSerialize(state);
    expect(() => applyFsaRestrictedStateEventAtomically(state, reference(close), { ...context, eventAt: closeAt })).toThrow();
    expect(canonicalSerialize(state)).toBe(reserved);
    const request = { ...raw.request, receipts: [paidClaim] };
    const event: FsaRestrictedOriginal = { kind: "reimbursement", eventId: "pending-settlement", revisionId: "1", status: "active",
      effectiveAt: raw.deposit.settledAt, publishedAt: raw.deposit.settledAt, knownAt: raw.deposit.settledAt, request,
      medicalProofId: raw.original.proofId, medicalReceiptId: raw.original.medicalReceiptId, expensePaymentId: raw.original.expensePaymentId,
      receiptId: `fsa-cash:${encodeURIComponent(raw.sourceId)}:receipt` };
    docs.set(event.eventId, event);
    const s = admit({ ...raw, request, provenance: provenance(request), original: { ...raw.original, incurredAt: approvedAt },
      restricted: { reference: reference(event), context: { runId: context.runId, eventAt: event.effectiveAt,
        asOf: context.asOf, dataCutoff: context.dataCutoff } } });
    applyRestrictedFsaMedicalOriginalAtomically(state, originalTransaction(s), originalRegistration(s), context);
    expect(state.accounts[ids.bank]?.cash).toEqual(money("500"));
    const receipt = qualifyFsaCashSource(s, context);
    const paidState = canonicalSerialize(state);
    docs.delete(event.eventId);
    expect(() => applyD2SettlementAtomically(state, receipt, context)).toThrow();
    expect(canonicalSerialize(state)).toBe(paidState);
    docs.set(event.eventId, event);
    // Decision and adjudication are independent of the actual paid BANK date.
    // A replacement receipt cannot spend the earlier reservation after changing
    // that approval, even with a freshly published source digest.
    const changedClaim: FsaReceipt = { ...paidClaim, reimbursement: {
      ...claim.reimbursement, adjudicatedAt: civilDate("2026-01-10"),
    } };
    const changedRequest = { ...request, receipts: [changedClaim] };
    const changedEvent = { ...event, request: changedRequest };
    docs.set(event.eventId, changedEvent);
    const changed = admit({ ...s, request: changedRequest, provenance: provenance(changedRequest),
      restricted: { reference: reference(changedEvent), context: s.restricted!.context } });
    expect(() => applyD2SettlementAtomically(state, qualifyFsaCashSource(changed, context), context)).toThrow();
    expect(canonicalSerialize(state)).toBe(paidState);
    const other = source("new-pending").request.receipts[0]!;
    if (other.reimbursement?.status !== "settled") throw new Error("Expected independent approval");
    const newPending: FsaReceipt = { ...other, payment: { status: "unpaid" }, reimbursement: {
      ...other.reimbursement, status: "pending", settlementId: null, settledAt: null,
    } };
    const extraRequest = { ...request, receipts: [paidClaim, newPending] };
    const extraEvent = { ...event, request: extraRequest };
    docs.set(event.eventId, extraEvent);
    const extra = admit({ ...s, request: extraRequest, provenance: provenance(extraRequest),
      restricted: { reference: reference(extraEvent), context: s.restricted!.context } });
    expect(() => applyD2SettlementAtomically(state, qualifyFsaCashSource(extra, context), context)).toThrow(/admitted adjudication event/);
    expect(canonicalSerialize(state)).toBe(paidState);
    docs.set(event.eventId, event);
    admit(s);
    expect(applyD2SettlementAtomically(state, receipt, context).status).toBe("committed");
    expect(applyD2SettlementAtomically(state, receipt, context).status).toBe("already_committed");
    expect(state.accounts[ids.bank]?.cash).toEqual(money("1500"));
    expect(authoritativeFsaRestrictedPlan(state, raw.original)).toMatchObject({ balance: { currentRemaining: money("1000") },
      reservations: { current: money("0"), prior: money("0") } });
    expect(authoritativeFsaRestrictedPlan(createAuthoritativeState(state), raw.original)?.reservations.current).toEqual(money("0"));
  });

  it("requires the funded original, then uses $200 of $1000 uniform restricted entitlement", () => {
    const { state, context } = fixture();
    const initial = source("restricted", "200", "2026-01-10", "2026-02-15");
    const original = { ...initial.original, amount: money("200") };
    const row = initial.request.receipts[0]!;
    if (row.payment.status !== "paid" || !row.decision) throw new Error("Expected paid fixture");
    const raw = { ...initial.request, plan: { ...initial.request.plan, annualElection: money("1000") },
      receipts: [{ ...row, incurredAmount: money("200"), payment: { ...row.payment, amount: money("200") },
        decision: { ...row.decision, eligibleAmount: money("200") } }] };
    const openAt = at("2026-01-01");
    const open: FsaRestrictedOriginal = { kind: "open", eventId: "open", revisionId: "1", status: "active", effectiveAt: openAt,
      publishedAt: openAt, knownAt: openAt, request: { ...raw, evaluatedAt: civilDate("2026-01-01"),
        historyThrough: civilDate("2026-01-01"), receipts: [] } };
    const deposit = { ...initial.deposit, bankCashBefore: money("1300") };
    const event: FsaRestrictedOriginal = { kind: "reimbursement", eventId: "deposit", revisionId: "1", status: "active",
      effectiveAt: deposit.settledAt, publishedAt: deposit.publishedAt, knownAt: deposit.knownAt, request: raw,
      medicalProofId: original.proofId, medicalReceiptId: original.medicalReceiptId, expensePaymentId: original.expensePaymentId,
      receiptId: "fsa-cash:source%3Arestricted:receipt" };
    const publisherId = "439-restricted-cash";
    registerFsaRestrictedOriginalPublisher({ publisherId, readActive: query => ({
      original: query.eventId === "open" ? open : event, completeThrough: query.context.dataCutoff,
    }) });
    const eventRef = (document: FsaRestrictedOriginal): FsaEventReference => ({ version: "fsa-restricted-original/v1", publisherId,
      scope: { householdId: original.householdId, personId: original.personId, employerId: original.employerId,
        planId: original.planId, planYearId: original.planYearId }, eventId: document.eventId, digest: fsaRestrictedOriginalDigest(document) });
    const cutoff = { runId: context.runId, asOf: context.asOf, dataCutoff: context.dataCutoff };
    applyFsaRestrictedStateEventAtomically(state, eventRef(open), { ...cutoff, eventAt: openAt });
    const s = admit({ ...initial, original, deposit, request: raw, provenance: provenance(raw),
      restricted: { reference: eventRef(event), context: { ...cutoff, eventAt: deposit.settledAt } } });
    const receipt = qualifyFsaCashSource(s, cutoff);
    const before = canonicalSerialize(state);
    expect(() => applyD2SettlementAtomically(state, receipt, cutoff)).toThrow();
    expect(canonicalSerialize(state)).toBe(before);
    const result = execute(s, fixture(2, state));
    expect(result.periods.flatMap(p => p.transactions).map(tx => tx.type)).toEqual(["fsa_medical_expense_payment", "fsa_expense_reimbursement"]);
    expect(result.state.accounts[ids.bank]!.cash).toEqual(money("1500"));
    expect(authoritativeFsaRestrictedPlan(result.state, original)?.balance).toMatchObject({
      employeeFunded: money("0"), currentRemaining: money("800"),
    });
    for (const state of [materializeExecutionState(result.state), cloneAuthoritativeState(result.state)])
      expect(authoritativeFsaRestrictedPlan(state, original)?.balance.currentRemaining).toEqual(money("800"));
    const missing = { ...result.state, d2PostedTransactions: {} };
    expect(() => authoritativeFsaRestrictedPlan(missing, original)).toThrow();
    const changedIndexedRoot = cloneAuthoritativeState(result.state);
    changedIndexedRoot.d2PostedTransactions = {};
    expect(() => authoritativeFsaRestrictedPlan(changedIndexedRoot, original)).toThrow();
  });
  it("binds a cash-only canonical forecast and replays the reimbursement month through the application", () => {
    const { model, context, published, request } = authoredCashRun(admit(source()));
    const result = runPersonalHouseholdForecast(model, request);
    if (result.status === "unavailable") throw new Error(result.message);
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("incomplete");
    expect(result.diagnostics.every(d => "severity" in d && d.severity === "warning" && d.code === "FSA_PAYROLL_TAX_INCOMPLETE")).toBe(true);
    expect(new Set(result.diagnostics.map(d => d.code))).toEqual(new Set(["FSA_PAYROLL_TAX_INCOMPLETE"]));
    expect(result.reachedThrough).toBe(context.simulationEnd);
    expect(result.requiresHealthSourceObservation).toBe(true);
    expect(result.points.map(point => point.cash.amount)).toEqual(["500", "1500"]);
    expect(result.points.at(-1)?.outputCapabilities).toMatchObject({
      fsaCashSettlement: { status: "complete" }, fsaPayrollTax: { status: "incomplete" },
    });
    const coldPoint = structuredClone(result.points[1]!);
    expect(inspectMonthlyMoney(coldPoint, model)).toMatchObject({ income: "0", cashChange: "1000", unallocated: "1000",
      health: { medicalPaid: "0", medicalReimbursed: "1000", netMedicalCashUse: "-1000" } });
    const comparison = comparePersonalHouseholdScenarios({ baselineScenarioId: context.scenarioId,
      baseline: { name: "Baseline", model, request }, alternatives: [{ name: "Same source", model, request }] });
    expect(comparison.status, JSON.stringify(comparison.diagnostics)).toBe("incomplete");
    expect(comparison.alternatives[0]?.points).toHaveLength(2);
    observeHouseholdReadModelSources(comparison, model);
    inventory.set(published.sourceId, { ...published, sources: [] });
    expect(runPersonalHouseholdForecast(model, request).status).toBe("unavailable");
    expect(() => inspectMonthlyMoney(result.points[1]!, model)).toThrow();
    expect(() => observeHouseholdReadModelSources(comparison, model)).toThrow();
    expect(() => observeHouseholdReadModelSources(structuredClone(comparison), model)).toThrow();
  });

  it("uses the actual full run for both engines and portable monthly replay", () => {
    const f = authoredCashRun(admit(source()));
    const { model, published, request } = f;
    const compilation = compileHouseholdKernelForRun(model, request.compiler, f.context);
    if (compilation.status !== "compiled") throw new Error(JSON.stringify(compilation.diagnostics));
    const { kernel } = compilation.value;
    const summary = runHouseholdKernel({ kernel, runContext: f.context });
    const detail = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
    const reference = runReference({ compiled: kernel.executable, runContext: f.context });
    for (const result of [summary, detail, reference]) {
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("incomplete");
      expect(result.diagnostics.every(d => d.severity !== "error")).toBe(true);
      expect(result.reachedThrough).toBe(f.context.simulationEnd);
      expect(result.periods).toHaveLength(2);
      expect(result.outputCapabilities).toMatchObject({
        fsaCashSettlement: { status: "complete" }, fsaPayrollTax: { status: "incomplete" },
      });
      expect(result.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
      expect(Object.values(result.state.d2PostedTransactions ?? {}).map(p => p.transaction.type).sort()).toEqual([
        "fsa_expense_reimbursement", "fsa_medical_expense_payment",
      ]);
      expect(Object.keys(result.state.d2SettlementReceipts ?? {})).toHaveLength(1);
    }
    expect(reference.periods.map(p => p.transactions.map(tx => tx.type))).toEqual([
      ["fsa_medical_expense_payment"], ["fsa_expense_reimbursement"],
    ]);
    const selected = detail.periods[1]!.period;
    expect(() => createPortableHouseholdReplayArtifact(summary)).toThrow(/HOUSEHOLD_REPLAY_BASIS_MISMATCH/);
    const application = runPersonalHouseholdForecast(model, request);
    if (application.status === "unavailable") throw new Error(application.message);
    const address = application.points[1]!.traceRefs.find(ref => ref.replayArtifact !== undefined)?.replayArtifact as { basis: unknown };
    expect(address.basis).toBeDefined();
    const artifact = address.basis;
    const portable = JSON.parse(JSON.stringify(artifact));
    const restored = restoreHouseholdForecastEvidence(portable, model);
    for (const forecast of [summary, restored, restoreHouseholdForecastEvidence(portable, model)]) {
      const replay = replayHouseholdForecastWindow(forecast, selected);
      expect(replay.periods).toEqual(detail.periods.slice(1));
      expect(replay.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
    }
    const foreignModel = createSyntheticPersonalDraft();
    for (const proof of [portable, JSON.parse(JSON.stringify(artifact))]) {
      expect(() => restoreHouseholdForecastEvidence(proof)).toThrow(/HOUSEHOLD_REPLAY_BASIS_MISMATCH/);
      expect(() => restoreHouseholdForecastEvidence(proof, foreignModel)).toThrow(/HOUSEHOLD_REPLAY_BASIS_MISMATCH/);
    }
    const foreign = { ...f.context, runId: domainId("run", "43910000-0000-4000-8000-000000000099") };
    expect(() => runHouseholdKernel({ kernel, runContext: foreign })).toThrow(/different run boundary/);
    expect(() => runReference({ compiled: kernel.executable, runContext: foreign })).toThrow(/different run boundary/);
    for (const changed of [{ ...f.context, dataCutoff: at("2029-12-30") },
      { ...f.context, simulationEnd: instant("2026-04-01T00:00:00.000Z") }]) {
      expect(() => runHouseholdKernel({ kernel, runContext: changed })).toThrow();
      expect(() => runReference({ compiled: kernel.executable, runContext: changed })).toThrow();
    }
    inventory.set(published.sourceId, { ...published, sources: [] });
    expect(() => replayHouseholdForecastWindow(summary, selected)).toThrow();
    expect(() => replayHouseholdForecastWindow(restored, selected)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(portable, model)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(JSON.parse(JSON.stringify(artifact)), model)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(artifact, model)).toThrow();
  });

  it("retains only the committed monthly prefix for an independently published conflicting deposit", () => {
    const f = fixture(), raw = source("run-prefix");
    const s = admit({ ...raw, deposit: { ...raw.deposit, bankCashBefore: money("499.99") } });
    const published: FsaCashInventory = { status: "complete", sourceId: "run-prefix", revision: "1", sources: input(s).sources,
      scope: { householdId: ids.household, memberIds: [ids.person], modelFingerprint: "synthetic-prefix", run: {
        runId: f.context.runId, scenarioId: f.context.scenarioId, asOf: f.context.asOf, dataCutoff: f.context.dataCutoff,
        simulationStart: f.context.simulationStart, simulationEnd: f.context.simulationEnd,
      } } };
    inventory.set(published.sourceId, published);
    const participant = createRunBoundFsaCashParticipant({ scope: published.scope, reference: {
      version: "fsa-cash-run-reference/v1", publisherId: "synthetic-fsa-inventory", sourceId: published.sourceId,
      revision: published.revision, digest: fsaCashInventoryDigest(published),
    } });
    const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [participant] });
    for (const result of [runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" }),
      runReference({ compiled: kernel.executable, runContext: f.context })]) {
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("incomplete");
      expect(result.diagnostics.some(d => d.severity === "error")).toBe(true);
      expect(result.periods).toHaveLength(1);
      expect(result.state.accounts[ids.bank]?.cash).toEqual(money("500"));
      expect(Object.keys(result.state.d2SettlementReceipts ?? {})).toHaveLength(0);
    }
  });

  it("schedules a selected restricted opening with no medical or wage event and reobserves it on cold replay", () => {
    const s = source();
    const { model, context, published, request } = authoredCashRun(s);
    const openAt = context.simulationStart;
    const open: FsaRestrictedOriginal = { kind: "open", eventId: "run-state-only-opening", revisionId: "1", status: "active",
      effectiveAt: openAt, publishedAt: openAt, knownAt: openAt,
      request: { ...s.request, receipts: [], evaluatedAt: civilDate("2026-01-01"), historyThrough: civilDate("2026-01-01"),
        plan: { ...s.request.plan, annualElection: money("1000") } } };
    let current: FsaRestrictedOriginal = open;
    const publisherId = "439-run-state-only-opening";
    registerFsaRestrictedOriginalPublisher({ publisherId, readActive: query => query.eventId === open.eventId
      ? { original: current, completeThrough: query.context.dataCutoff } : undefined });
    const reference: FsaEventReference = {
      version: "fsa-restricted-original/v1", publisherId, eventId: open.eventId, digest: fsaRestrictedOriginalDigest(open),
      scope: { householdId: s.original.householdId, personId: s.original.personId, employerId: s.original.employerId,
        planId: s.original.planId, planYearId: s.original.planYearId },
    };
    const selectedInventory: FsaCashInventory = { ...published, sources: [], stateEvents: [{ reference, at: openAt }],
      memberSelections: [{ personId: ids.person, status: "elected", plans: [reference.scope] }] };
    inventory.set(published.sourceId, selectedInventory);
    const selectedRequest = { ...request, compiler: { ...request.compiler, fsaCashSource: {
      ...request.compiler.fsaCashSource, version: "fsa-cash-run-reference/v2" as const, digest: fsaCashInventoryDigest(selectedInventory),
    } } };
    const compilation = compileHouseholdKernelForRun(model, selectedRequest.compiler, context);
    if (compilation.status !== "compiled") throw new Error(JSON.stringify(compilation.diagnostics));
    const { kernel } = compilation.value;
    const summary = runHouseholdKernel({ kernel, runContext: context });
    const detail = runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" });
    const referenceResult = runReference({ compiled: kernel.executable, runContext: context });
    for (const result of [summary, detail, referenceResult]) {
      expect(result.reachedThrough).toBe(context.simulationEnd);
      expect(result.diagnostics.every(d => d.severity !== "error")).toBe(true);
      expect(authoritativeFsaRestrictedPlan(result.state, reference.scope)?.balance.currentRemaining).toEqual(money("1000"));
      expect(result.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
      expect(Object.keys(result.state.fsaRestrictedEvents ?? {})).toHaveLength(1);
      expect(Object.keys(result.state.d2PostedTransactions ?? {})).toHaveLength(0);
    }
    const application = runPersonalHouseholdForecast(model, selectedRequest);
    if (application.status === "unavailable") throw new Error(application.message);
    const address = application.points[1]!.traceRefs.find(ref => ref.replayArtifact !== undefined)?.replayArtifact as { basis: unknown };
    const portable = JSON.parse(JSON.stringify(address.basis));
    const restored = restoreHouseholdForecastEvidence(portable, model);
    const replay = replayHouseholdForecastWindow(restored, detail.periods[1]!.period);
    expect(authoritativeFsaRestrictedPlan(replay.state, reference.scope)?.balance.currentRemaining).toEqual(money("1000"));
    for (const run of [
      (observer: import("../../../../src/diagnostics/index.js").PerformanceObserver) => runHouseholdKernel({ kernel, runContext: context }, observer),
      (observer: import("../../../../src/diagnostics/index.js").PerformanceObserver) => runReference({ compiled: kernel.executable, runContext: context }, observer),
    ]) {
      let callbacks = 0;
      expect(() => run({ clock: { now: () => 0 }, context: { runId: String(context.runId), dataClassification: "synthetic",
        modelCounts: {}, executionLocation: "local_node", cacheState: "not_applicable" },
        sink: { record: () => { callbacks++; current = { ...open, status: "withdrawn" }; } },
      })).toThrow();
      expect(callbacks).toBeGreaterThan(0);
      current = open;
    }
    const omittedOpening: FsaCashInventory = { ...selectedInventory, stateEvents: [] };
    inventory.set(published.sourceId, omittedOpening);
    expect(compileHouseholdKernelForRun(model, { ...selectedRequest.compiler, fsaCashSource: {
      ...selectedRequest.compiler.fsaCashSource, digest: fsaCashInventoryDigest(omittedOpening),
    } }, context).status).not.toBe("compiled");
    inventory.set(published.sourceId, selectedInventory);
    current = { ...open, status: "withdrawn" };
    expect(() => replayHouseholdForecastWindow(restored, detail.periods[1]!.period)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(portable, model)).toThrow();
  });

  it.each([false, true])("executes selected legacy-original carryover with an already open successor = %s", overlapping => {
    const raw = source();
    const { model, context: initial, published, request } = authoredCashRun(raw);
    const context = { ...initial, simulationEnd: instant("2028-05-01T00:00:00.000Z") };
    const closeDate = civilDate("2027-04-01"), closeAt = at(closeDate);
    const priorScope = { householdId: ids.household, personId: ids.person, employerId: raw.original.employerId,
      planId: raw.original.planId, planYearId: "2026" };
    const successorScope = { ...priorScope, planYearId: "2027" };
    const thirdScope = { ...priorScope, planYearId: "2028" };
    const successorPeriod = { start: civilDate("2027-01-01"), endExclusive: civilDate("2028-01-01") };
    const thirdPeriod = { start: civilDate("2028-01-01"), endExclusive: civilDate("2029-01-01") };
    const secondCloseDate = civilDate("2028-04-01"), secondCloseAt = at(secondCloseDate);
    const priorPlan: FsaPlan = { ...raw.request.plan, annualElection: money("180"), yearEnd: {
      kind: "carryover", planCap: money("100"), legalCap: money("150"), nextEnrollment: { ...successorScope,
        period: successorPeriod, enrolled: true, evidence: evidence("health_fsa_next_enrollment", fsaScopeId(successorScope)) },
    } };
    const successorPlan: FsaPlan = { ...raw.request.plan, ...successorScope, period: successorPeriod, coverage: successorPeriod,
      annualElection: money("1000"), planEvidence: evidence("health_fsa_plan", fsaScopeId(successorScope)),
      law: { ...raw.request.plan.law!, planYearId: "2027", evidence: evidence("health_fsa_law", "2027") },
      members: [{ memberId: ids.person, coverage: successorPeriod,
        evidence: evidence("health_fsa_member", [fsaScopeId(successorScope), ids.person].map(encodeURIComponent).join("/")) }],
      submitEndExclusive: secondCloseDate, yearEnd: { kind: "carryover", planCap: money("100"), legalCap: money("150"),
        nextEnrollment: { ...thirdScope, period: thirdPeriod, enrolled: true, evidence: evidence("health_fsa_next_enrollment", fsaScopeId(thirdScope)) } } };
    const thirdPlan: FsaPlan = { ...successorPlan, ...thirdScope, period: thirdPeriod, coverage: thirdPeriod,
      planEvidence: evidence("health_fsa_plan", fsaScopeId(thirdScope)),
      law: { ...successorPlan.law!, planYearId: "2028", evidence: evidence("health_fsa_law", "2028") },
      members: [{ memberId: ids.person, coverage: thirdPeriod,
        evidence: evidence("health_fsa_member", [fsaScopeId(thirdScope), ids.person].map(encodeURIComponent).join("/")) }],
      submitEndExclusive: civilDate("2029-04-01"), yearEnd: { kind: "forfeiture" } };
    const requestAt = (plan: FsaPlan, date: ReturnType<typeof civilDate>): FsaRequest => ({
      ...raw.request, plan, receipts: [], payroll: [], evaluatedAt: date, historyThrough: date,
      historyEvidence: evidence("health_fsa_complete_history", fsaScopeId(plan)), priorCarryover: null,
    });
    const chain = { publisherId: `selected-legacy-chain:${overlapping}`, chainId: "2026-2027" };
    const secondChain = { ...chain, chainId: "2027-2028" };
    const transferId = `selected-legacy-transfer:${overlapping}`;
    const secondTransferId = `${transferId}:second`;
    const transferEvidence = evidence("health_fsa_finalized_carryover", transferId);
    const expectedTransfer: FsaPriorCarryover = { from: priorScope, to: successorScope, fromPeriod: priorPlan.period,
      transferId, effectiveAt: successorPeriod.start, sourceClosingEntitlement: money("180"), planCap: money("100"), legalCap: money("150"),
      amount: money("100"), yearEndKind: "carryover", finalized: true, consumedProofIds: [], evidence: transferEvidence };
    const medical = source(`selected-carryover:${overlapping}`, "150", "2027-04-10", "2027-04-15");
    const row = medical.request.receipts[0]!;
    if (row.payment.status !== "paid" || row.reimbursement?.status !== "settled" || !row.decision)
      throw new Error("Expected an independently paid successor medical claim");
    const claim: FsaReceipt = { ...row, ...successorScope, incurredAmount: money("150"),
      payment: { ...row.payment, amount: money("150") }, decision: { ...row.decision, eligibleAmount: money("150") },
      reimbursement: { ...row.reimbursement, allocations: [{ planYearId: "2026", amount: money("100") },
        { planYearId: "2027", amount: money("50") }] } };
    const medicalRequest: FsaRequest = { ...requestAt(successorPlan, civilDate("2027-04-15")), receipts: [claim], priorCarryover: expectedTransfer };
    const paid = { ...medical.original, ...successorScope, amount: money("150") };
    const deposit = { ...medical.deposit, bankCashBefore: money("1350") };
    const publishers = { plan: "employer", election: "employer", calendar: "employer", law: "law", yearEnd: "employer",
      carryoverLaw: "law", termination: "employer", enrollment: "employer", history: "administrator", claims: "administrator",
      paid: "medical-bank", reimbursed: "deposit-bank", payroll: "payroll", closeout: "administrator", transfers: "administrator" };
    let available = true;
    const owner = registerFsaYearChainOriginalProvider({ publisherId: chain.publisherId, publishers, read: query => {
      if (!available) return undefined;
      const prior = query.year === "prior", second = query.ref.chainId === secondChain.chainId;
      const plan = second ? prior ? successorPlan : thirdPlan : prior ? priorPlan : successorPlan;
      const scope = second ? prior ? successorScope : thirdScope : prior ? priorScope : successorScope;
      const subject = fsaScopeId(scope), evaluatedAt = second ? secondCloseDate : closeDate, publishedAt = second ? secondCloseAt : closeAt;
      const hasClaim = second && prior;
      const bankFact = { proofId: paid.proofId, receiptId: paid.medicalReceiptId, memberId: paid.memberId,
        accountId: ids.bank, ownerId: ids.person, householdBank: false, amount: money("150") };
      const values: FsaYearOriginalRoles = {
        plan: { instrumentFamily: plan.instrumentFamily, planEvidence: plan.planEvidence, planElectionLimit: plan.planElectionLimit,
          planEmployerLimit: plan.planEmployerLimit, uniformCoverage: plan.uniformCoverage, allocationPolicy: plan.allocationPolicy,
          submitEndExclusive: plan.submitEndExclusive },
        election: { annualElection: plan.annualElection, employerContribution: plan.employerContribution },
        calendar: evidence("health_fsa_calendar", subject), law: plan.law!, yearEnd: plan.yearEnd!,
        carryoverLaw: plan.yearEnd?.kind === "carryover" ? { planYearId: scope.planYearId, planCap: money("100"), legalCap: money("150"),
          evidence: evidence("health_fsa_carryover_law", subject) } : null,
        termination: plan.termination!, enrollment: { coverage: plan.coverage, members: plan.members, enrolledAtStart: true },
        history: { through: evaluatedAt, evidence: evidence("health_fsa_complete_history", subject) },
        claims: hasClaim ? [claim] : [], paid: hasClaim ? [{ ...bankFact, bankEventId: paid.approvalId,
          paymentRef: paid.expensePaymentId, payeeId: paid.payeeId, occurredAt: paid.paidAt }] : [],
        reimbursed: hasClaim ? [{ ...bankFact, bankEventId: deposit.paymentId, settlementId: `settlement:selected-carryover:${overlapping}`,
          employerId: paid.employerId, occurredAt: deposit.settledAt }] : [], payroll: [], closeout: null,
        transfers: { proposedTransferId: second ? secondTransferId : transferId, openingTransfer: hasClaim ? expectedTransfer : null, competing: [] },
      };
      const rows = <R extends FsaYearOriginalRole>(role: R): readonly FsaYearOriginal<R>[] => [{
        publisherId: publishers[role], scope, period: plan.period, sourceId: `${query.ref.chainId}:${subject}:${role}`, revisionId: "1",
        version: "synthetic/v1", replaces: null, publishedAt, knownAt: publishedAt, effectiveAt: publishedAt,
        originalContent: `synthetic ${role}`, status: "published", value: values[role],
      }];
      return { version: "fsa-year-original-inventory/v1", query, complete: true, scope, period: plan.period,
        roles: { plan: rows("plan"), election: rows("election"), calendar: rows("calendar"), law: rows("law"), yearEnd: rows("yearEnd"),
          carryoverLaw: rows("carryoverLaw"), termination: rows("termination"), enrollment: rows("enrollment"), history: rows("history"),
          claims: rows("claims"), paid: rows("paid"), reimbursed: rows("reimbursed"), payroll: rows("payroll"), closeout: rows("closeout"), transfers: rows("transfers") } };
    } });
    const closeout = owner.closeoutInputs(chain, context, closeDate);
    if (!closeout) throw new Error("Expected independently sourced year-chain closeout");
    const secondCloseout = owner.closeoutInputs(secondChain, context, secondCloseDate);
    if (!secondCloseout) throw new Error("Expected independently sourced successor closeout after medical reimbursement");
    const secondTransferEvidence = evidence("health_fsa_finalized_carryover", secondTransferId);
    const secondTransfer: FsaPriorCarryover = { from: successorScope, to: thirdScope, fromPeriod: successorPeriod,
      transferId: secondTransferId, effectiveAt: thirdPeriod.start, sourceClosingEntitlement: money("950"), planCap: money("100"), legalCap: money("150"),
      amount: money("100"), yearEndKind: "carryover", finalized: true, consumedProofIds: [paid.proofId], evidence: secondTransferEvidence };
    const stamp = (eventId: string, effectiveAt: typeof closeAt) => ({ eventId, effectiveAt, publishedAt: effectiveAt,
      knownAt: effectiveAt, revisionId: "1", status: "active" as const });
    const first: FsaRestrictedOriginal = { ...stamp("first", context.simulationStart), kind: "open",
      request: requestAt(priorPlan, priorPlan.period.start) };
    const close: FsaRestrictedOriginal = { ...stamp("close", closeAt), kind: "close", closeout, transferEvidence };
    const nextAt = overlapping ? instant("2027-01-01T00:00:00.000Z") : closeAt;
    const next: FsaRestrictedOriginal = { ...stamp("next", nextAt), kind: "open", request: {
      ...requestAt(successorPlan, civilDate(nextAt.slice(0, 10))), priorCarryover: overlapping ? null : expectedTransfer,
    } };
    const reimbursement: FsaRestrictedOriginal = { ...stamp("reimbursement", deposit.settledAt), kind: "reimbursement", request: medicalRequest,
      medicalProofId: paid.proofId, medicalReceiptId: paid.medicalReceiptId, expensePaymentId: paid.expensePaymentId,
      receiptId: `fsa-cash:${encodeURIComponent(medical.sourceId)}:receipt` };
    const secondClose: FsaRestrictedOriginal = { ...stamp("second-close", secondCloseAt), kind: "close", closeout: secondCloseout,
      transferEvidence: secondTransferEvidence };
    const thirdAt = overlapping ? instant("2028-01-01T00:00:00.000Z") : secondCloseAt;
    const third: FsaRestrictedOriginal = { ...stamp("third", thirdAt), kind: "open", request: {
      ...requestAt(thirdPlan, civilDate(thirdAt.slice(0, 10))), priorCarryover: overlapping ? null : secondTransfer,
    } };
    const documents = new Map([first, close, next, reimbursement, secondClose, third].map(doc => [doc.eventId, doc] as const));
    const publisherId = `selected-legacy-restricted:${overlapping}`;
    registerFsaRestrictedOriginalPublisher({ publisherId, readActive: query => {
      const original = documents.get(query.eventId);
      return original && { original, completeThrough: query.context.dataCutoff };
    } });
    const sourceRef = (doc: FsaRestrictedOriginal, scope: typeof priorScope): FsaEventReference => ({
      version: "fsa-restricted-original/v1" as const, publisherId, eventId: doc.eventId, digest: fsaRestrictedOriginalDigest(doc),
      scope,
    });
    const stateEvents = [third, secondClose, next, close, first].map(doc => ({ at: doc.effectiveAt,
      reference: sourceRef(doc, doc.eventId === "third" ? thirdScope : doc.eventId === "next" || doc.eventId === "second-close" ? successorScope : priorScope) }));
    const actualMedical = admit({ ...medical, original: paid, deposit, request: medicalRequest, provenance: provenance(medicalRequest),
      restricted: { reference: sourceRef(reimbursement, successorScope), context: { runId: context.runId, eventAt: deposit.settledAt,
        asOf: context.asOf, dataCutoff: context.dataCutoff } } });
    const selected: FsaCashInventory = { ...published, scope: { ...published.scope, run: { ...published.scope.run,
      simulationEnd: context.simulationEnd } }, sources: input(actualMedical).sources, stateEvents,
      memberSelections: [{ personId: ids.person, status: "elected" as const, plans: [priorScope, successorScope, thirdScope] }] };
    inventory.set(published.sourceId, selected);
    const compiler = { ...request.compiler, cashFlow: { ...request.compiler.cashFlow, months: 28, simulationEnd: "2028-05-01" },
      fsaCashSource: { ...request.compiler.fsaCashSource, version: "fsa-cash-run-reference/v2" as const,
        digest: fsaCashInventoryDigest(selected) } };
    const compiled = compileHouseholdKernelForRun(model, compiler, context);
    if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
    const { kernel } = compiled.value;
    const summary = runHouseholdKernel({ kernel, runContext: context });
    const referenceRun = runReference({ compiled: kernel.executable, runContext: context });
    for (const result of [summary, referenceRun]) {
      expect(result.reachedThrough).toBe(context.simulationEnd);
      expect(authoritativeFsaRestrictedPlan(result.state, thirdScope)?.balance).toMatchObject({
        currentRemaining: money("1000"), priorRemaining: money("100"),
      });
      expect(result.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
      expect(result.state.identities.postedTransactionIds).toHaveLength(2);
      expect(Object.keys(result.state.fsaRestrictedEvents ?? {})).toHaveLength(6);
      expect(Object.values(result.state.fsaRestrictedEvents ?? {}).map(proof => proof.effect)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "close", forfeiture: money("80"), transfer: expect.objectContaining({ amount: money("100") }) }),
        expect.objectContaining({ kind: "reimbursement", prior: money("100"), current: money("50") }),
        expect.objectContaining({ kind: "close", forfeiture: money("850"), transfer: expect.objectContaining({ amount: money("100") }) }),
      ]));
    }
    const application = runPersonalHouseholdForecast(model, { ...request, compiler });
    if (application.status === "unavailable") throw new Error(application.message);
    const address = application.points.at(-1)!.traceRefs.find(row => row.replayArtifact !== undefined)?.replayArtifact as { basis: unknown };
    const restored = restoreHouseholdForecastEvidence(JSON.parse(JSON.stringify(address.basis)), model);
    const replay = replayHouseholdForecastWindow(restored, summary.periods.at(-1)!.period);
    expect(authoritativeFsaRestrictedPlan(replay.state, thirdScope)?.balance.priorRemaining).toEqual(money("100"));
    const paidMonth = summary.periods.find(period => period.period.start === instant("2027-04-01T00:00:00.000Z"))!;
    const paidReplay = replayHouseholdForecastWindow(restored, paidMonth.period);
    expect(authoritativeFsaRestrictedPlan(paidReplay.state, successorScope)?.balance).toMatchObject({ currentRemaining: money("950"), priorRemaining: money("0") });
    expect(paidReplay.periods.flatMap(period => period.transactions).map(tx => tx.type)).toEqual(["fsa_medical_expense_payment", "fsa_expense_reimbursement"]);
    available = false;
    expect(() => replayHouseholdForecastWindow(restored, summary.periods.at(-1)!.period)).toThrow();
  });

  it("admits a second member only with the actual selected no-election inventory", () => {
    const { model: single, context, published, request } = authoredCashRun(source());
    const model = {
      ...single, objects: { ...single.objects,
        Household: [{ ...(single.objects.Household![0] as Record<string, JsonValue>), members: [ids.person, ids.other] }],
        Person: [single.objects.Person![0]!, { ...(single.objects.Person![0] as Record<string, JsonValue>), person_id: ids.other }],
      },
    } as PortableModelEnvelope;
    const selectedInventory: FsaCashInventory = { ...published, sources: [], stateEvents: [],
      scope: { ...published.scope, modelFingerprint: modeledPayrollKey(model), memberIds: [ids.person, ids.other].sort() },
      memberSelections: [{ personId: ids.person, status: "no_election" }, { personId: ids.other, status: "no_election" }],
    };
    const compilerFor = (sourceInventory: FsaCashInventory) => ({
      ...request.compiler, fsaCashSource: { ...request.compiler.fsaCashSource,
        version: "fsa-cash-run-reference/v2" as const, digest: fsaCashInventoryDigest(sourceInventory) },
    });
    inventory.set(published.sourceId, selectedInventory);
    const compilation = compileHouseholdKernelForRun(model, compilerFor(selectedInventory), context);
    if (compilation.status !== "compiled") throw new Error(JSON.stringify(compilation.diagnostics));
    const { kernel } = compilation.value;
    for (const result of [runHouseholdKernel({ kernel, runContext: context }), runReference({ compiled: kernel.executable, runContext: context })]) {
      expect(result.reachedThrough).toBe(context.simulationEnd);
      expect(result.diagnostics.every(d => d.severity !== "error")).toBe(true);
      expect(result.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
      expect(Object.keys(result.state.fsaRestrictedEvents ?? {})).toHaveLength(0);
    }
    const application = runPersonalHouseholdForecast(model, { ...request, compiler: compilerFor(selectedInventory) });
    if (application.status === "unavailable") throw new Error(application.message);
    const address = application.points.at(-1)!.traceRefs.find(row => row.replayArtifact !== undefined)?.replayArtifact as { basis: unknown };
    const portable = JSON.parse(JSON.stringify(address.basis));
    const restored = restoreHouseholdForecastEvidence(portable, model);
    const period = { start: instant("2026-02-01T00:00:00.000Z"), end: context.simulationEnd };
    const replay = replayHouseholdForecastWindow(restored, period);
    expect(replay.periods).toHaveLength(1);
    expect(replay.state.accounts[ids.bank]?.cash).toEqual(money("1500"));
    expect(Object.keys(replay.state.fsaRestrictedEvents ?? {})).toHaveLength(0);
    for (const foreign of [{ ...context, asOf: instant("2030-01-01T00:00:00.000Z") },
      { ...context, dataCutoff: instant("2029-12-30T00:00:00.000Z") }]) {
      expect(() => runHouseholdKernel({ kernel, runContext: foreign })).toThrow();
      expect(() => runReference({ compiled: kernel.executable, runContext: foreign })).toThrow();
    }
    const missing: FsaCashInventory = { ...selectedInventory, stateEvents: [],
      memberSelections: [{ personId: ids.person, status: "no_election" as const }] };
    inventory.set(published.sourceId, missing);
    expect(compileHouseholdKernelForRun(model, compilerFor(missing), context).status).not.toBe("compiled");
    expect(() => replayHouseholdForecastWindow(restored, period)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(portable, model)).toThrow();
  });

  it("rejects a legacy $200 reimbursement around a $1000 restricted opening and on cold import", () => {
    const s = admit(source("legacy-before-opening", "200"));
    const { state, context } = fixture();
    const receipt = qualifyFsaCashSource(s, context);
    const openAt = instant("2026-01-01T00:00:00.000Z");
    const open: FsaRestrictedOriginal = { kind: "open", eventId: "compatibility-open", revisionId: "1", status: "active",
      effectiveAt: openAt, publishedAt: openAt, knownAt: openAt,
      request: { ...s.request, receipts: [], evaluatedAt: civilDate("2026-01-01"), historyThrough: civilDate("2026-01-01"),
        plan: { ...s.request.plan, annualElection: money("1000") } } };
    const publisherId = "439-legacy-opening-reconciliation";
    registerFsaRestrictedOriginalPublisher({ publisherId, readActive: query => ({ original: open, completeThrough: query.context.dataCutoff }) });
    const openIn = (target: typeof state) => applyFsaRestrictedStateEventAtomically(target, {
      version: "fsa-restricted-original/v1", publisherId, eventId: open.eventId, digest: fsaRestrictedOriginalDigest(open),
      scope: { householdId: s.original.householdId, personId: s.original.personId, employerId: s.original.employerId,
        planId: s.original.planId, planYearId: s.original.planYearId },
    }, { ...context, eventAt: openAt });

    const legacy = cloneAuthoritativeState(state);
    expect(applyD2SettlementAtomically(legacy, receipt, context).status).toBe("committed");
    expect(legacy.d2SettlementReceipts?.[receipt.id]?.amount).toEqual(money("200"));
    const legacyBefore = canonicalSerialize(legacy);
    expect(() => openIn(legacy)).toThrow(/legacy or unmatched reimbursement history/);
    expect(canonicalSerialize(legacy)).toBe(legacyBefore);

    expect(openIn(state).balance.currentRemaining).toEqual(money("1000"));
    const restrictedBefore = canonicalSerialize(state);
    expect(() => applyD2SettlementAtomically(state, receipt, context)).toThrow(/require canonical lot consumption/);
    expect(canonicalSerialize(state)).toBe(restrictedBefore);

    expect(() => createAuthoritativeState({ ...legacy, fsaRestrictedEvents: state.fsaRestrictedEvents!,
      identities: { ...legacy.identities, externalIdempotencyKeys: [
        ...legacy.identities.externalIdempotencyKeys, ...state.identities.externalIdempotencyKeys,
      ] } })).toThrow(/legacy or unmatched reimbursement history/);
  });

  it("requires the exact independent service invoice for mixed Medicare expense admission", () => {
    const legacy = admit(source()), original = legacy.original, { context } = fixture();
    const invoice: FsaMedicalServiceOriginal = { kind: "rendered_medical_service", invoiceId: "service-invoice",
      issuerId: original.payeeId, payeeId: original.payeeId, memberId: original.memberId, receiptId: original.medicalReceiptId,
      revision: "1", paymentId: original.expensePaymentId, incurredAt: original.incurredAt, amount: original.amount,
      publishedAt: original.paidAt, knownAt: original.paidAt };
    expect(() => verifyFsaCashExpenseIndependence(createFsaCashParticipant(input(legacy)), context, new Set())).toThrow(/medical service evidence/);
    const current = admit({ ...legacy, original: { ...original, medicalService: { issuerId: invoice.issuerId,
      invoiceId: invoice.invoiceId, revision: invoice.revision, digest: fsaMedicalServiceDigest(invoice) } } });
    const participant = createFsaCashParticipant(input(current));
    expect(() => verifyFsaCashExpenseIndependence(participant, context, new Set())).toThrow(/invoice unavailable/);
    invoices.set(invoice.invoiceId, invoice);
    expect(() => verifyFsaCashExpenseIndependence(participant, context, new Set())).not.toThrow();
    expect(() => verifyFsaCashExpenseIndependence(participant, context, new Set([invoice.invoiceId]))).toThrow(/overlaps/);
    invoices.set(invoice.invoiceId, { ...invoice, amount: invoice.amount.minus(money("0.01")) });
    expect(() => verifyFsaCashExpenseIndependence(participant, context, new Set())).toThrow(/differs/);
  });

  it("executes and archives the original payment and credit in the standalone reference household", () => {
    const s = admit(source());
    const { kernel, context } = fixture();
    const compiled = attachFsaCash(kernel, input(s)).executable;
    const result = runReference({ compiled, runContext: context });
    expect(result.periods.map(period => period.transactions.map(tx => tx.type))).toEqual([
      ["fsa_medical_expense_payment"], ["fsa_expense_reimbursement"],
    ]);
    expect(result.periods.map(period => period.cash.amount.toString())).toEqual(["500", "1500"]);
    expect(Object.values(result.state.d2SettlementReceipts ?? {})).toMatchObject([
      { kind: "fsa_paid_reimbursement", amount: money("1000") },
    ]);
    const genuine = compiled.participants!.find(participant => participant.id === "d2_fsa_cash")!;
    const { portableCodec: _codec, ...reservedIdOnly } = genuine;
    const prepare = () => { throw new Error("Impostor prepared"); };
    const observe = () => { throw new Error("Impostor observed"); };
    for (const impostor of [
      { ...reservedIdOnly, prepare, observe },
      { ...genuine, id: "test_fsa_codec_impostor", prepare, observe },
    ]) {
      const refused = runReference({ compiled: { ...compiled, participants: [impostor] }, runContext: context });
      expect(refused.periods.flatMap(period => period.transactions)).toEqual([]);
      expect(refused.status).toBe("incomplete");
      expect(refused.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "source_not_qualified" })]));
      const summary = runHouseholdKernel({ kernel, participants: [impostor], runContext: context });
      expect(summary.status).toBe("incomplete");
      expect(summary.state.d2PostedTransactions ?? {}).toEqual({});
      expect(summary.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "source_not_qualified" })]));
    }
  });

  it("binds full canonical UTF-8 evidence by v2 digest in both participant and canonical receipt", () => {
    const s = admit({ ...source(), version: "synthetic/é/v1" }), f = fixture(), out = execute(s, f);
    expect(out.periods, JSON.stringify(out.diagnostics)).toHaveLength(2);
    const fingerprint = fsaCashSourceFingerprint(s);
    expect(fingerprint).toBe(`fsa-cash-source/v2:sha256:${sha256(canonicalSerialize(s))}`);
    expect(createFsaCashParticipant(input(s))).toMatchObject({ version: "paid-expense-reimbursement/v2", portableCodec: "d2-fsa-cash/v2",
      economicInputs: { sources: [{ sourceId: s.sourceId, expectedSource: fingerprint }] } });
    const r = Object.values(out.state.d2SettlementReceipts!)[0]!;
    if (r.kind !== "fsa_paid_reimbursement") throw new Error("Expected FSA receipt");
    expect(r.source.sourceId).toBe(s.sourceId);
    expect(r.source.sourceVersion).toBe(canonicalSerialize({ version: s.version, inputs: fingerprint }));
    expect(r.source.sourceVersion).not.toContain("medical:one");
    expect(r.sourceEvidenceFingerprint).not.toContain("Fixed artificial plan; not law");
    expect(r.eligibleExpense.equals(money("1000"))).toBe(true);
    expect(r.amount.equals(money("1000"))).toBe(true);
    const before = canonicalSerialize(out.state);
    requalifyD2SettlementReceiptHistory(out.state, f.context);
    expect(applyD2SettlementAtomically(out.state, r, f.context).status).toBe("already_committed");
    expect(canonicalSerialize(out.state)).toBe(before);
    store.set(s.sourceId, { ...s, version: "changed-provider-version" });
    expect(() => requalifyD2SettlementReceiptHistory(out.state, f.context)).toThrow();
    expect(applyD2SettlementAtomically(out.state, r, f.context).status).toBe("incomplete");
    expect(canonicalSerialize(out.state)).toBe(before);
    // The digest detects change; it does not approve a non-paid original.
    const invalid = { ...s, original: { ...s.original, approvalId: "" } };
    expect(reject(invalid).periods).toEqual([]);
  });

  it("rejects malformed reference versions and every changed source domain despite a copied digest", () => {
    const s = admit(source()), pinned = input(s);
    for (const expectedSource of [canonicalSerialize(s), "", "a".repeat(64),
      fsaCashSourceFingerprint(s).replace("/v2:", "/v3:"), fsaCashSourceFingerprint(s).slice(0, -1)]) {
      expect(() => createFsaCashParticipant({ sources: [{ sourceId: s.sourceId, expectedSource }] })).toThrow(FsaCashIncomplete);
    }
    const changed: FsaCashSource[] = [
      { ...s, sourceId: "other-source" }, { ...s, version: "v2" },
      { ...s, original: { ...s.original, amount: money("999.99") } },
      { ...s, deposit: { ...s.deposit, paymentApprovalId: "different" } },
      { ...s, deposit: { ...s.deposit, knownAt: at("2026-02-16") } },
      { ...s, request: { ...s.request, plan: { ...s.request.plan, annualElection: money("1999.99") } } },
      { ...s, provenance: s.provenance.map((p, i) => i ? p : { ...p, publishedAt: at("2025-01-02") }) },
      { ...s, request: { ...s.request, payroll: [{ ...s.request.plan, contributionId: "yearly-payroll",
        effectiveAt: civilDate("2026-01-15"), sourceAccountId: ids.bank, contributionSource: "employee_salary_reduction",
        amount: money("50"), status: "pending", postingRef: null, evidence: evidence("health_fsa_payroll", "yearly-payroll") }] } },
    ];
    for (const raw of changed) {
      expect(fsaCashSourceFingerprint(raw)).not.toBe(fsaCashSourceFingerprint(s));
      store.set(s.sourceId, raw);
      expect(() => createFsaCashParticipant(pinned)).toThrow(FsaCashIncomplete);
    }
    store.delete(s.sourceId);
    expect(() => createFsaCashParticipant(pinned)).toThrow(FsaCashIncomplete);
  });

  it("keeps 1/12/120 authenticated references and receipt bindings proportional without raw originals", () => {
    const sources = Array.from({ length: 120 }, (_, i) => admit(source(String(i).padStart(3, "0"))));
    const f = fixture(), sizes: number[] = [];
    for (const count of [1, 12, 120]) {
      const refs = input(...sources.slice(0, count)), p = createFsaCashParticipant(refs);
      expect(p.economicInputs).toEqual(refs);
      expect(refs.sources.every(r => /^fsa-cash-source\/v2:sha256:[a-f0-9]{64}$/.test(r.expectedSource))).toBe(true);
      const config = canonicalSerialize(p.economicInputs);
      expect(config).not.toContain("Fixed artificial plan; not law");
      expect(config).not.toContain("bankCashBefore");
      sizes.push(config.length);
      const bindings = sources.slice(0, count).map(s => qualifyFsaCashSource(s, f.context).source);
      expect(bindings.every(b => b.sourceVersion.includes("fsa-cash-source/v2:sha256:")
        && !b.sourceVersion.includes("medical:"))).toBe(true);
      expect(canonicalSerialize(bindings).length).toBeLessThanOrEqual(canonicalSerialize(bindings.slice(0, 1)).length * count);
    }
    expect((sizes[2]! - sizes[1]!) * 11).toBe((sizes[1]! - sizes[0]!) * 108);
  });

  it("restores historical v1 only against exact publisher, receipt and original proof agreement", () => {
    const s = admit(source()), f = fixture(13), legacy = legacyParticipant(s, f.context.simulationEnd);
    const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [legacy] });
    const summary = runHouseholdKernel({ kernel, runContext: f.context });
    expect(summary.periods, JSON.stringify(summary.diagnostics)).toHaveLength(13);
    expect(summary.state.accounts[ids.bank]!.cash.equals(money("1500"))).toBe(true);
    const r = Object.values(summary.state.d2SettlementReceipts!)[0]!;
    expect(r.source.sourceVersion).toBe(canonicalSerialize({ version: s.version, inputs: canonicalSerialize(s) }));
    const artifact = createPortableHouseholdReplayArtifact(summary), selected = summary.periods[12]!.period;
    const restored = restorePortableHouseholdReplayArtifact(JSON.parse(JSON.stringify(artifact)));
    const replay = replayHouseholdForecastWindow(restored, selected);
    expect(replay.state).toEqual(summary.state);
    expect(replay.state.d2PostedTransactions).toEqual(summary.state.d2PostedTransactions);
    expect(replay.state.identities).toEqual(summary.state.identities);
    requalifyD2SettlementReceiptHistory(replay.state, f.context);
    expect(applyD2SettlementAtomically(replay.state, r, f.context).status).toBe("already_committed");
    const noOriginal = cloneAuthoritativeState(replay.state);
    expect(() => {
      delete noOriginal.d2PostedTransactions![originalTransaction(s).id];
      requalifyD2SettlementReceiptHistory(noOriginal, f.context);
    }).toThrow();
    // A compact v2 participant cannot relabel a v1 receipt or rewrite an
    // existing canonical journal. A prior untouched period may complete as a
    // non-posting prefix before the legacy receipt is encountered; that later
    // period must fail closed and preserve the entire original state.
    const mixed = runHouseholdKernel({ kernel: attachFsaCash(fixture(13, summary.state).kernel, input(s)), runContext: f.context });
    expect(mixed.status).toBe("incomplete");
    expect(mixed.periods).toHaveLength(1);
    expect(mixed.state).toEqual(summary.state);
    expect(mixed.state.d2SettlementReceipts).toEqual(summary.state.d2SettlementReceipts);
    expect(mixed.state.d2PostedTransactions).toEqual(summary.state.d2PostedTransactions);
    expect(mixed.state.identities).toEqual(summary.state.identities);

    // Tamper only the legacy full-source receipt binding, and recompute outer
    // integrity: independent receipt requalification must still reject it.
    const changedVersion = canonicalSerialize({ version: s.version, inputs: canonicalSerialize({ ...s, version: "forged" }) });
    let edits = 0;
    const change = (v: unknown): unknown => {
      if (v === r.source.sourceVersion) { edits++; return changedVersion; }
      if (Array.isArray(v)) return v.map(change);
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, change(x)]));
      return v;
    };
    const encoded = JSON.stringify(change(JSON.parse(artifact.encoded)));
    expect(edits).toBeGreaterThan(0);
    expect(() => restorePortableHouseholdReplayArtifact({ ...artifact, encoded,
      integrity: createInputFingerprint({ runContext: f.context, openingState: encoded }) })).toThrow();
    const dir = mkdtempSync(join(tmpdir(), "pfm-fsa-legacy-"));
    try {
      const payload = join(dir, "payload.json"); writeFileSync(payload, JSON.stringify({ artifact, selected }));
      for (const mode of ["available", "missing", "amended", "original_changed", "unregistered"]) {
        const worker = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
          fileURLToPath(new URL("./portableWorker.ts", import.meta.url))], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 20_000,
          env: { ...process.env, PFM_FSA_CASH_PAYLOAD: payload, PFM_FSA_CASH_SOURCE: mode } });
        expect(worker.error).toBeUndefined(); expect(worker.status, worker.stderr).toBe(0);
        expect(JSON.parse(worker.stdout)).toEqual(mode === "available"
          ? { state: canonicalSerialize(replay.state), periods: canonicalSerialize(replay.periods) } : { rejected: true });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
    store.set(s.sourceId, { ...s, original: { ...s.original, approvalId: "amended" } });
    expect(() => restorePortableHouseholdReplayArtifact({ ...artifact })).toThrow();
    expect(() => requalifyD2SettlementReceiptHistory(replay.state, f.context)).toThrow();
  // One 13-period historical run plus five fresh publisher processes; v1 proof
  // compatibility is isolated here without changing the ordinary test timeout.
  }, 60_000);

  it.each(["1000", "500"])("pays expense in January and actual $%s deposit in February without earned income", amount => {
    const s = admit(source("one", amount)), f = fixture(), before = canonicalSerialize({ s, state: f.state });
    const out = execute(s, f);
    expect(out.periods, JSON.stringify(out.diagnostics)).toHaveLength(2);
    expect(out.periods[0]!.cash.equals(money("500"))).toBe(true);
    expect(out.periods[1]!.cash.equals(money(amount).plus(money("500")))).toBe(true);
    expect(out.periods.map(p => p.transactions.length)).toEqual([1, 1]);
    expect(out.periods.every(p => p.statements.income.isZero())).toBe(true);
    expect(out.periods[0]!.statements.expenses.equals(money("1000"))).toBe(true);
    expect(out.periods[1]!.statements.expenses.equals(money(amount).negated())).toBe(true);
    const archive = Object.values(out.state.d2PostedTransactions!);
    expect(archive).toHaveLength(2);
    expect(archive.find(p => p.registration.role === "original")!.transaction.date).toBe(s.original.paidAt);
    expect(out.state.identities.postedTransactionIds).toHaveLength(2);
    expect(out.state.positions).toEqual({}); expect(out.state.obligations).toEqual({});
    expect(out.state.identities.settlementIds).toHaveLength(1);
    expect(evaluateFsa(s.request).entitlement!.employeePayrollToDate.isZero()).toBe(true);
    expect(out.outputCapabilities?.fsaPayrollTax?.status).toBe("incomplete");
    if (amount === "1000") expect(out.outputCapabilities?.fsaCashSettlement?.status).toBe("complete");
    if (amount === "500") {
      expect(out.outputCapabilities?.fsaCashSettlement?.status).toBe("incomplete");
      expect(out.diagnostics.some(d => d.code === "entitlement_installment_port_required")).toBe(true);
      const result = applyD2SettlementAtomically(out.state, qualifyFsaCashSource(s, f.context), f.context);
      expect(result).toMatchObject({ status: "already_committed", remainingReimbursement: {
        reason: "entitlement_installment_port_required", unreimbursedExpense: money("500") } });
    }
    expect(canonicalSerialize({ s, state: f.state })).toBe(before);
  });

  it("does not label an unpaid future plan deposit as complete after medical cash is spent", () => {
    const s = admit(source()), out = execute(s, fixture(1));
    expect(out.periods).toHaveLength(1);
    expect(out.outputCapabilities?.fsaCashSettlement?.status).toBe("incomplete");
    expect(out.diagnostics.some(d => d.code === "FSA_REIMBURSEMENT_PENDING")).toBe(true);
    expect(out.state.d2SettlementReceipts).toBeUndefined();
  });
  it("commits the earlier original without requiring future reimbursement approval", () => {
    const base = source(), s = admit({ ...base, deposit: { ...base.deposit, status: "pending" } });
    const jan = execute(s, fixture(1));
    expect(jan.periods).toHaveLength(1);
    expect(jan.state.accounts[ids.bank]!.cash.equals(money("500"))).toBe(true);
    expect(Object.values(jan.state.d2PostedTransactions!)[0]!.registration.role).toBe("original");
    expect(jan.state.d2SettlementReceipts).toBeUndefined();
  });

  it.each(["0", "1000.01", "2000.01"])("rejects illegal approval %s", amount => { reject(source("excess", amount)); });
  it.each(["declined", "pending"] as const)("documentary settled flag cannot authorize a %s BANK deposit", status => {
    const s = source(); reject({ ...s, deposit: { ...s.deposit, status } });
  });
  it("requires actual paid originals and independently confirmed deposits", () => {
    const s = source(); reject(receipt(s, { payment: { status: "unpaid" } }));
    reject({ ...s, deposit: { ...s.deposit, paymentApprovalId: "" } });
    reject({ ...s, original: { ...s.original, approvalId: "" } });
    reject(receipt(s, { reimbursement: { status: "not_adjudicated" } }));
  });
  it.each(["payeeId", "planId", "planYearId", "memberId"] as const)("rejects changed %s", field => {
    const s = source(); reject(receipt(s, { [field]: "changed" }));
  });
  it("rejects wrong BANK/owner and a mismatched independently sourced amount", () => {
    const s = source();
    reject({ ...s, deposit: { ...s.deposit, ownerId: ids.other } });
    reject({ ...s, deposit: { ...s.deposit, bankAccountId: ids.other as unknown as typeof ids.bank } });
    reject({ ...s, deposit: { ...s.deposit, amount: money("999") } });
    const f = fixture(), state = cloneAuthoritativeState(f.state);
    state.accounts[ids.bank] = { ...state.accounts[ids.bank]!, ownerId: ids.other };
    reject(s, fixture(2, state));
  });
  it("does not fund the original with its later reimbursement", () => {
    const s = source(), state = cloneAuthoritativeState(fixture().state);
    state.accounts[ids.bank]!.cash = money("500");
    const out = reject({ ...s, original: { ...s.original, bankCashBefore: money("500") } }, fixture(2, state));
    expect(out.periods).toEqual([]); expect(out.state).toEqual(state);
  });
  it("refuses a purported actual BANK payment confirmed before it occurred", () => {
    const s = source(), earlier = { ...s, original: { ...s.original,
      publishedAt: at("2025-01-01"), knownAt: at("2025-01-02") } };
    const out = reject(earlier);
    expect(out.periods).toEqual([]);
    expect(out.state.identities.postedTransactionIds).toHaveLength(0);
  });
  it("requires exact source-owner timestamps rather than civil dates or publication text", () => {
    const s = source();
    for (const knownAt of ["2025-01-02", at("2026-03-01")] as const) {
      const bad = { ...s, provenance: s.provenance.map((p, n) => n ? p : { ...p, knownAt: knownAt as typeof p.knownAt }) };
      reject(bad);
    }
    reject({ ...s, provenance: s.provenance.slice(1) });
    reject({ ...s, provenance: [...s.provenance, s.provenance[0]!] });
    const missing = { ...s, provenance: s.provenance.map(p => ({ ...p, publishedAt: undefined })) } as unknown as FsaCashSource;
    reject(missing);
  });
  it("refuses a BANK deposit reported posted before its actual settlement", () => {
    const s = source();
    reject({ ...s, deposit: { ...s.deposit,
      publishedAt: at("2025-01-01"), knownAt: at("2025-01-02") } });
    reject({ ...s, deposit: { ...s.deposit,
      publishedAt: at("2026-02-15"), knownAt: at("2026-02-14") } });
  });
  it("declines future legal eligibility and sources beyond the run cutoff", () => {
    const s = source(), f = fixture();
    reject(s, { ...f, context: { ...f.context, dataCutoff: at("2024-12-31") } });
    const request = { ...s.request, plan: { ...s.request.plan, law: { ...s.request.plan.law!,
      evidence: { ...s.request.plan.law!.evidence, projectionStatus: "explicit_projected" as const } } } };
    reject({ ...s, request, provenance: provenance(request) });
  });
  it("does not requalify a legacy posted ID without an actual archived original", () => {
    const s = admit(source()), state = cloneAuthoritativeState(fixture().state);
    applyAccountingTransactionAtomically(state, originalTransaction(s));
    const out = reject(s, fixture(1, state, "2026-02"));
    expect(out.diagnostics.map(d => d.code)).toContain("original_journal_unavailable");
    expect(out.state).toEqual(state);
  });
  it("accepts a canonical original already committed at its payment date", () => {
    const s = admit(source()), state = cloneAuthoritativeState(fixture().state);
    applyAccountingTransactionAtomically(state, originalTransaction(s), originalRegistration(s));
    const out = execute(s, fixture(1, state, "2026-02"));
    expect(out.periods).toHaveLength(1); expect(out.periods[0]!.transactions).toHaveLength(1);
    expect(out.state.accounts[ids.bank]!.cash.equals(money("1500"))).toBe(true);
  });
  it("replays committed history once and refuses changed source or a second installment", () => {
    const s = admit(source("one", "500")), first = execute(s);
    const repeated = execute(s, fixture(2, first.state));
    expect(repeated.periods).toHaveLength(2);
    expect(repeated.periods.every(p => p.transactions.length === 0)).toBe(true);
    expect(repeated.state).toEqual(first.state);
    const changed = { ...s, version: "amended" }; admit(changed);
    const attached = input(s);
    expect(() => createFsaCashParticipant(attached)).toThrow(FsaCashIncomplete);
    admit(s);
    const second = source("installment", "500");
    const alias = { ...second, request: s.request, original: s.original };
    reject(alias, fixture(2, first.state));
  });
  it("refuses a receipt tampered after qualification despite a copied source fingerprint", () => {
    const s = admit(source()), f = fixture(), state = cloneAuthoritativeState(f.state);
    applyAccountingTransactionAtomically(state, originalTransaction(s), originalRegistration(s));
    const r = qualifyFsaCashSource(s, f.context), before = canonicalSerialize(state);
    expect(() => applyD2SettlementAtomically(state, { ...r, amount: money("999") }, f.context)).toThrow();
    expect(canonicalSerialize(state)).toBe(before);
  });
  it("requires canonical receipts for historical settled claims and complete source usage", () => {
    const s = source(), older = source("older", "500", "2026-01-02", "2026-01-03");
    const request = { ...s.request, receipts: [older.request.receipts[0]!, s.request.receipts[0]!] };
    const out = reject({ ...s, request, provenance: provenance(request) });
    expect(out.diagnostics.map(d => d.code)).toContain("posted_journal_unavailable");
  });
  it("does not post payroll intents or give a second wage/tax benefit; conflicting payroll fails eligibility", () => {
    const s = source(), p = s.request.plan;
    const payroll = { householdId: p.householdId, personId: p.personId, employerId: p.employerId, planId: p.planId, planYearId: p.planYearId,
      contributionId: "payroll", effectiveAt: civilDate("2026-01-15"), sourceAccountId: ids.bank, contributionSource: "employee_salary_reduction" as const,
      amount: money("50"), status: "pending" as const, postingRef: null, evidence: evidence("health_fsa_payroll", "payroll") };
    const request = { ...s.request, payroll: [payroll] };
    const good = admit({ ...s, request, provenance: provenance(request) }), out = execute(good);
    expect(out.periods).toHaveLength(2); expect(out.state.identities.postedTransactionIds).toHaveLength(2);
    expect(out.periods.every(p => p.statements.income.isZero())).toBe(true);
    const conflicting = { ...request, payroll: [payroll, { ...payroll, amount: money("51") }] };
    reject({ ...s, request: conflicting, provenance: provenance(conflicting) });
  });
  it("uses the unchanged owner for prior-year grace, runout and unsupported carryover", () => {
    const base = source("grace", "1000", "2027-02-10", "2027-03-10");
    const request = { ...base.request, plan: { ...base.request.plan,
      yearEnd: { kind: "grace_period" as const, incurredEndExclusive: civilDate("2027-03-16") } } };
    const s = admit({ ...base, request, provenance: provenance(request) });
    expect(execute(s, fixture(2, undefined, "2027-02")).periods).toHaveLength(2);
    const outside = { ...request, plan: { ...request.plan, yearEnd: { kind: "forfeiture" as const } } };
    reject({ ...s, request: outside, provenance: provenance(outside) }, fixture(2, undefined, "2027-02"));
    const late = receipt(s, { submittedAt: civilDate("2027-04-01") });
    reject(late, fixture(2, undefined, "2027-02"));
    const forged = { ...s.request, priorCarryover: {} } as unknown as typeof s.request;
    reject({ ...s, request: forged }, fixture(2, undefined, "2027-02"));
  });
  it("delegates year-chain eligibility while applying zero carryover", () => {
    const base = source(), prior = { ...base.request, receipts: [], evaluatedAt: civilDate("2027-01-01"), historyThrough: civilDate("2027-01-01") };
    const plan = { ...prior.plan, planYearId: "2027", period: { start: civilDate("2027-01-01"), endExclusive: civilDate("2028-01-01") },
      coverage: { start: civilDate("2027-01-01"), endExclusive: civilDate("2028-01-01") }, submitEndExclusive: civilDate("2028-04-01") };
    const scope = fsaScopeId(plan);
    const successor = { ...prior, plan: { ...plan, planEvidence: evidence("health_fsa_plan", scope),
      law: { ...plan.law!, planYearId: "2027", evidence: evidence("health_fsa_law", "2027") },
      members: [{ memberId: ids.person, coverage: plan.coverage, evidence: evidence("health_fsa_member", [scope, ids.person].map(encodeURIComponent).join("/")) }] },
      historyEvidence: evidence("health_fsa_complete_history", scope) };
    const chain: FsaYearChainRequest = { prior, successor, transferId: "chain", carryoverLaw: null, externalCloseout: null,
      competingTransfers: [], expectedInputs: { prior: fsaYearChainFingerprint(prior), successor: fsaYearChainFingerprint(successor) },
      calendar: { prior: evidence("health_fsa_calendar", fsaScopeId(prior.plan)), successor: evidence("health_fsa_calendar", scope) } };
    expect(bindFsaYearChain(chain).appliedCarryover.isZero()).toBe(true);
    const s = admit({ ...base, request: prior, yearChain: chain, provenance: provenance({ prior, chain }) });
    expect(() => qualifyFsaCashSource(s, fixture().context)).toThrow(FsaCashIncomplete);
    expect(bindFsaYearChain(chain).appliedCarryover.isZero()).toBe(true);
  });

  it("rejects unordered same-time BANK work across members and admits an actual signed sequence", () => {
    const a0 = source("a"), b0 = source("b"), member = ids.other;
    const plan = { ...a0.request.plan, members: [...a0.request.plan.members, { memberId: member,
      coverage: a0.request.plan.coverage, evidence: evidence("health_fsa_member", [fsaScopeId(a0.request.plan), member].map(encodeURIComponent).join("/")) }] };
    const request = { ...a0.request, plan, receipts: [a0.request.receipts[0]!, { ...b0.request.receipts[0]!, memberId: member }] };
    const a = { ...a0, request, provenance: provenance(request), original: { ...a0.original, bankCashBefore: money("2500") } };
    const b = { ...b0, request, provenance: provenance(request), original: { ...b0.original, memberId: member } };
    const state = cloneAuthoritativeState(fixture().state); state.accounts[ids.bank]!.cash = money("2500");
    admit(a); admit(b); const f = fixture(2, state);
    const unordered = runHouseholdKernel({ kernel: attachFsaCash(f.kernel, input(a, b)), runContext: f.context, resultTier: "detail" });
    expect(unordered.periods).toEqual([]); expect(unordered.state).toEqual(state);
    const signed = (s: FsaCashSource, position: number, cash: string): FsaCashSource => ({ ...s,
      original: { ...s.original, executionOrder: { sequenceId: "medical-bank-signed", position } },
      deposit: { ...s.deposit, bankCashBefore: money(cash), executionOrder: { sequenceId: "plan-bank-signed", position } } });
    const aa = admit(signed(a, 1, "500")), bb = admit(signed(b, 2, "1500"));
    const ordered = runHouseholdKernel({ kernel: attachFsaCash(f.kernel, input(bb, aa)), runContext: f.context, resultTier: "detail" });
    expect(ordered.periods, JSON.stringify(ordered.diagnostics)).toHaveLength(2);
    expect(ordered.state.accounts[ids.bank]!.cash.equals(money("2500"))).toBe(true);
    expect(ordered.state.identities.postedTransactionIds).toHaveLength(4);
  });
  it.each(["1000", "500"])("admits signed same-instant expense then $%s deposit with independent original funding", amount => {
    const base = source("same", amount, "2026-01-10", "2026-01-10");
    const s = admit({ ...base,
      original: { ...base.original, executionOrder: { sequenceId: "actual-bank-sequence", position: 1 } },
      deposit: { ...base.deposit, executionOrder: { sequenceId: "actual-bank-sequence", position: 2 } } });
    const out = execute(s, fixture(1));
    expect(out.periods, JSON.stringify(out.diagnostics)).toHaveLength(1);
    // Period reporting has the established (date, transaction ID) canonical sort;
    // actual source-signed execution order is proven by writer archive insertion.
    expect(out.periods[0]!.transactions.map(tx => tx.type)).toEqual(["fsa_expense_reimbursement", "fsa_medical_expense_payment"]);
    // Canonical archive enumeration is sorted by ID rather than posting time.
    // Both exact signed postings must exist; settlement BANK opening can match
    // only after the funded original has actually executed.
    expect(out.state.d2PostedTransactions?.[originalTransaction(s).id]?.registration.role).toBe("original");
    expect(out.state.d2PostedTransactions?.[qualifyFsaCashSource(s, fixture(1).context).paymentTransaction.id]?.registration.role).toBe("settlement");
    expect(out.state.accounts[ids.bank]!.cash.equals(money("500").plus(money(amount)))).toBe(true);
    expect(Object.values(out.state.d2PostedTransactions ?? {})).toHaveLength(2);
    const state = cloneAuthoritativeState(fixture().state); state.accounts[ids.bank]!.cash = money("500");
    const unfunded = { ...s, original: { ...s.original, bankCashBefore: money("500") } };
    expect(reject(unfunded, fixture(1, state)).periods).toEqual([]);
  });
  it("rejects a competing payroll BANK event regardless of participant iteration order", () => {
    const base = source("same", "1000", "2026-01-10", "2026-01-10");
    const s = admit({ ...base,
      original: { ...base.original, executionOrder: { sequenceId: "actual-bank-sequence", position: 1 } },
      deposit: { ...base.deposit, executionOrder: { sequenceId: "actual-bank-sequence", position: 2 } } });
    // Establish that this source can execute by itself; only the competing participant is unsupported.
    expect(execute(s, fixture(1)).periods).toHaveLength(1);
    const payroll: HouseholdKernelParticipant = { id: "synthetic-payroll", version: "v1", economicInputs: {}, prepare: () => ({ id: "synthetic-payroll", operations: [{
      descriptor: { id: "paycheck", domain: "cash_flow", sequencingInstant: s.original.paidAt, dependsOn: [], traceRefs: [],
        resourceAccesses: [{ kind: "account_cash", accountId: ids.bank, mode: "produce" }] }, execute: candidate => ({ ...candidate, facts: {} }),
    }] }) };
    for (const participants of [[payroll, createFsaCashParticipant(input(s))], [createFsaCashParticipant(input(s)), payroll]]) {
      const f = fixture(1), out = runHouseholdKernel({ kernel: applyHouseholdExecutionOverlay(f.kernel, { participants }), runContext: f.context, resultTier: "detail" });
      expect(out.periods).toEqual([]); expect(out.state).toEqual(f.state);
    }
  });
  it("rolls back original, archive, funding and identities when a later operation in the same period fails", () => {
    const s = admit(source("one", "1000", "2026-01-10", "2026-01-20")), f = fixture(1);
    const failure: HouseholdKernelParticipant = { id: "late-failure", version: "v1", economicInputs: {}, prepare: () => ({ id: "late-failure", operations: [{
      descriptor: { id: "fail", domain: "synthetic", sequencingInstant: at("2026-01-25"), dependsOn: [], resourceAccesses: [], traceRefs: [] },
      execute: () => { throw new FsaCashIncomplete("source_unavailable", "Late synthetic failure"); },
    }] }) };
    const kernel = applyHouseholdExecutionOverlay(attachFsaCash(f.kernel, input(s)), { participants: [createFsaCashParticipant(input(s)), failure] });
    const out = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
    expect(out.periods).toEqual([]); expect(out.state).toEqual(f.state);
    expect(out.state.identities.postedTransactionIds).toEqual([]);
    expect(out.state.d2PostedTransactions).toBeUndefined(); expect(out.state.d2SettlementReceipts).toBeUndefined();
  });

  it.each([13, 25])("preserves %s-month detail/summary and fresh-process portable source re-derivation", months => {
    const s = admit(source()), f = fixture(months), kernel = attachFsaCash(f.kernel, input(s));
    expect(attachFsaCash(kernel, input(s))).toBe(kernel);
    const summary = runHouseholdKernel({ kernel, runContext: f.context });
    const detail = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
    expect(detail.periods, JSON.stringify(detail.diagnostics)).toHaveLength(months);
    expect(summary.periods).toHaveLength(months); expect(summary.state).toEqual(detail.state);
    expect(detail.state.identities.postedTransactionIds).toHaveLength(2);
    const artifact = createPortableHouseholdReplayArtifact(summary), selected = detail.periods.at(-1)!.period;
    const restored = restorePortableHouseholdReplayArtifact(JSON.parse(JSON.stringify(artifact)));
    const replay = replayHouseholdForecastWindow(restored, selected);
    expect(replay.state).toEqual(detail.state); expect(replay.periods).toEqual(detail.periods.slice(-1));
    const dir = mkdtempSync(join(tmpdir(), "pfm-fsa-cash-"));
    try {
      const payload = join(dir, "payload.json"); writeFileSync(payload, JSON.stringify({ artifact, selected }));
      for (const mode of ["available", "missing", "amended", "original_changed", "timestamp_changed", "unregistered"] as const) {
        const worker = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
          fileURLToPath(new URL("./portableWorker.ts", import.meta.url))], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, PFM_FSA_CASH_PAYLOAD: payload, PFM_FSA_CASH_SOURCE: mode } });
        expect(worker.status, worker.stderr).toBe(0);
        if (mode === "available") expect(JSON.parse(worker.stdout)).toEqual({ state: canonicalSerialize(replay.state), periods: canonicalSerialize(replay.periods) });
        else expect(JSON.parse(worker.stdout)).toEqual({ rejected: true });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
    store.delete(s.sourceId);
    expect(() => restorePortableHouseholdReplayArtifact(artifact)).toThrow();
  }, 60_000);
});
