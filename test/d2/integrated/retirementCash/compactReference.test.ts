import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { money } from "../../../../src/values/index.js";
import { accountingTransactionId, createAccountingLeg, createAccountingTransaction } from "../../../../src/accounting/index.js";
import { calculationTraceId } from "../../../../src/lineage/index.js";
import { instant } from "../../../../src/time/index.js";
import { sha256 } from "../../../../src/rules/tax/t1b/contentIdentity.js";
import { attachRetirementCash, createRetirementCashParticipant, createReferencedRetirementCashParticipant,
  createSelectedRetirementCashParticipant, evaluateFundedRmdSatisfaction, type FundedRetirementCashReferences } from "../../../../src/simulation/d2/integration/retirementCash/index.js";
import { retirementRawSourceDigest, qualifyRetirementRecordedSource, type RetirementRawSource } from "../../../../src/simulation/d2/integration/retirementCash/source.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel, replayHouseholdForecastWindow,
  type HouseholdKernelParticipant } from "../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { portableHouseholdParticipant, restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { funded, ordinaryHouseholdModel, publishOrdinaryWithdrawal, sources } from "./fundedScenario.js";
import { fixture, ids } from "./scenario.js";
import { applyRetirementDistributionAtomically, cloneAuthoritativeState, createAuthoritativeState, requalifyRetirementDistributionHistory,
  registerHouseholdEconomicOriginalAuthority, registerRetirementDistributionSourceAuthority, retirementDistributionSourceFingerprint,
  taxBalanceIds, type RetirementDistributionRecord } from "../../../../src/state/index.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import type { EvidenceWorkerRequest, ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";

describe("Single independently sourced ordinary retirement distribution", () => {
  it("keeps a historical native v2 issuer admissible beside a raw custodian with a strict frontier", () => {
    const opening = fixture().state;
    const f = fixture(1, { ...opening, accounts: { ...opening.accounts,
      [ids.bank]: { ...opening.accounts[ids.bank]!, ownerId: ids.household } } });
    const effectiveAt = instant("2026-06-10T00:00:00.000Z"), operationId = "historical-native-v2-withdrawal";
    const { selection, raw } = publishOrdinaryWithdrawal(f, "mixed-native-issuers", {
      sourceCashBefore: "976.83", bankCashBefore: "223.17", bankEffectiveAt: effectiveAt,
    });
    const state = createAuthoritativeState(f.state);
    const admitted = qualifyRetirementRecordedSource(raw, selection.operationId, f.context, selection.contentDigest);
    if (admitted.status !== "qualified" || !admitted.distribution.nativeHousehold) throw new Error("Missing raw fixture source");
    const route = admitted.distribution.nativeHousehold.route!;
    const transactionId = accountingTransactionId(operationId), publisherId = "synthetic-historical-retirement-v2";
    const source = { sourceId: "historical-custody", sourceVersion: "1", ruleVersion: "historical-liquid-cash-v1",
      publishedAt: effectiveAt, knownAt: effectiveAt, sourceApprovalId: "historical-ownership",
      paymentApprovalId: "historical-authorized-amount", householdId: ids.household, personId: ids.person };
    const context = { ...admitted.distribution.nativeHousehold.context, eventAt: effectiveAt, eventId: operationId };
    const witness = { original: { version: "household-economic-original/v1", family: "retirement", publisherId,
      sourceId: source.sourceId, revisionId: "1", digest: "historical-original-revision-1" }, source: { kind: "account", id: ids.ira },
      payer: { kind: "person", id: ids.person }, beneficiary: ids.person } as const;
    const gross = money("23.17");
    const historical: RetirementDistributionRecord = { version: "retirement-distribution/v2", transactionId, originalPostingProofId: transactionId,
      operationId, withdrawalId: "historical-claim", authorizationId: "historical-withdrawal-instruction", householdId: ids.household,
      personId: ids.person, sourceAccountId: ids.ira, destinationAccountId: ids.bank, effectiveAt, taxYear: 2026, gross, netBank: gross,
      withholding: money("0"), instrumentFamily: "traditional_ira", taxBucket: "pretax", beneficiaryId: null, distributionKind: "ordinary_cash",
      source, sourceEvidenceFingerprint: retirementDistributionSourceFingerprint(source), traceIds: [calculationTraceId("historical-custody:1")],
      allocations: [], rmdSatisfaction: "not_applied", tax: "incomplete",
      nativeHousehold: { version: "native-household-posting/v1", transactionId, family: "retirement", cashRole: "bank", context, route, originals: [witness] } };
    const journal = createAccountingTransaction({ id: transactionId, type: "retirement_cash_transfer", date: effectiveAt, legs: [
      createAccountingLeg({ type: "cash", posting: "debit", amount: gross, accountId: ids.bank, cashFlowClass: "investing" }),
      createAccountingLeg({ type: "cash", posting: "credit", amount: gross, accountId: ids.ira, cashFlowClass: "investing" }),
    ] });
    let historicalActive = true;
    registerRetirementDistributionSourceAuthority({ qualify: binding => historicalActive && binding.sourceId === source.sourceId
      ? { status: "qualified", distribution: historical } : { status: "incomplete", reason: "source_unavailable" } }, { publisherId });
    registerHouseholdEconomicOriginalAuthority("retirement", publisherId, { qualify: (ref, observed) =>
      historicalActive && canonicalSerialize(ref) === canonicalSerialize(witness.original) && canonicalSerialize(observed) === canonicalSerialize(context)
        ? { witness, context, transaction: journal, requiredFamilies: ["retirement"] } : undefined });
    try {
      expect(() => applyRetirementDistributionAtomically(state, { ...historical, gross: money("23.18"), netBank: money("23.18") }, f.context))
        .toThrow(/journal changed/);
      expect(canonicalSerialize(state)).toBe(canonicalSerialize(f.state));
      expect(applyRetirementDistributionAtomically(state, historical, f.context).status).toBe("qualified");
      const priorProof = state.d2PostedTransactions![transactionId];
      const stale = createAuthoritativeState(state);
      stale.accounts[ids.ira]!.cash = money("976.82");
      const staleBefore = canonicalSerialize(stale);
      expect(() => applyRetirementDistributionAtomically(stale, admitted.distribution, f.context)).toThrow(/independently confirmed/);
      expect(canonicalSerialize(stale)).toBe(staleBefore);
      const kernel = applyHouseholdExecutionOverlay(fixture(1, state).kernel, { participants: [createSelectedRetirementCashParticipant(selection)] });
      const result = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
      const frozen = runReference({ compiled: kernel.executable, runContext: f.context });
      expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
      expect(result.periods[0]!.transactions.map(tx => tx.id)).toEqual([selection.operationId]);
      expect(result.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
      expect(result.state).toEqual(frozen.state);
      expect(result.state.accounts[ids.ira]!.cash).toEqual(money("479.20"));
      expect(result.state.accounts[ids.bank]!.cash).toEqual(money("700.99"));
      expect(result.state.positions[taxBalanceIds("US:FEDERAL", "2026").creditPositionId]!.carryingValue).toEqual(money("19.81"));
      expect(result.state.d2PostedTransactions?.[transactionId]).toEqual(priorProof);
      expect(Object.values(result.state.retirementDistributionAllocations ?? {})).toHaveLength(2);
      const cold = createAuthoritativeState(result.state);
      requalifyRetirementDistributionHistory(cold, f.context, true);
      const prefix = canonicalSerialize(cold);
      historicalActive = false;
      expect(() => requalifyRetirementDistributionHistory(cold, f.context, true)).toThrow(/original unavailable/);
      historicalActive = true;
      sources.delete(raw.sourceId);
      expect(() => requalifyRetirementDistributionHistory(cold, f.context, true)).toThrow(/original unavailable/);
      expect(canonicalSerialize(cold)).toBe(prefix);
    } finally { historicalActive = false; sources.delete(raw.sourceId); }
  });

  it.each([
    { withheld: "19.81", bank: "677.82", net: "477.82" },
    { withheld: "0", bank: "697.63", net: "497.63" },
    { withheld: "497.63", bank: "200", net: "0" },
  ])("posts literal gross, net and credit cents for withholding $withheld", ({ withheld, bank, net }) => {
    const opening = fixture().state;
    const f = fixture(1, { ...opening, accounts: { ...opening.accounts,
      [ids.bank]: { ...opening.accounts[ids.bank]!, ownerId: ids.household } } });
    const { selection, raw } = publishOrdinaryWithdrawal(f, `literal-withholding:${withheld}`, { withholding: withheld });
    const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createSelectedRetirementCashParticipant(selection)] });
    const request = { kernel, runContext: f.context, resultTier: "detail" as const };
    try {
      const result = runHouseholdKernel(request);
      const reference = runReference({ compiled: kernel.executable, runContext: f.context });
      expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
      expect(result.state).toEqual(reference.state);
      expect(result.periods[0]!.transactions).toEqual(reference.periods[0]!.transactions);
      const journal = Object.values(result.state.retirementDistributionAllocations ?? {});
      expect(journal).toMatchObject([{ gross: money("497.63"), netBank: money(net),
        withholding: money(withheld), allocations: [], rmdSatisfaction: "not_applied", tax: "incomplete" }]);
      expect(result.state.accounts[ids.ira]!.cash).toEqual(money("502.37"));
      expect(result.state.accounts[ids.bank]!.cash).toEqual(money(bank));
      const creditId = taxBalanceIds("US:FEDERAL", "2026").creditPositionId;
      expect(result.state.positions[creditId]?.carryingValue ?? money("0")).toEqual(money(withheld));
      expect(result.periods[0]!.statements.income).toEqual(money("0"));
      sources.delete(raw.sourceId);
      expect(() => runHouseholdKernel(request)).toThrow(/independent retirement custodian original/);
    } finally { sources.delete(raw.sourceId); }
  });

  it("reobserves a raw custodian posting at a later cutoff without rewriting its journal clock", () => {
    const opening = fixture().state;
    const f = fixture(1, { ...opening, accounts: { ...opening.accounts,
      [ids.bank]: { ...opening.accounts[ids.bank]!, ownerId: ids.household } } });
    const { selection, raw } = publishOrdinaryWithdrawal(f, "raw-custodian-later-observation");
    const later = { asOf: instant("2026-07-02T00:00:00.000Z"), dataCutoff: instant("2026-07-01T00:00:00.000Z") };
    try {
      const state = createAuthoritativeState(f.state);
      const original = qualifyRetirementRecordedSource(raw, selection.operationId, f.context, selection.contentDigest);
      if (original.status !== "qualified") throw new Error("Expected a liquid original");
      expect(applyRetirementDistributionAtomically(state, original.distribution, f.context).status).toBe("qualified");
      const restored = createAuthoritativeState(state), prefix = canonicalSerialize(restored);
      requalifyRetirementDistributionHistory(restored, later, true);
      expect(restored.accounts[ids.ira]!.cash).toEqual(money("502.37"));
      expect(restored.accounts[ids.bank]!.cash).toEqual(money("677.82"));
      sources.delete(raw.sourceId);
      expect(() => requalifyRetirementDistributionHistory(restored, later, true)).toThrow(/original unavailable/);
      expect(canonicalSerialize(restored)).toBe(prefix);
    } finally { sources.delete(raw.sourceId); }
  });

  it.each([
    { account: "retirement", sourceCashBefore: "999.99" },
    { account: "BANK", bankCashBefore: "200.01" },
  ])("preserves the entire prefix after a one-cent $account cash mismatch", ({ account, ...frontier }) => {
    const opening = fixture().state;
    const f = fixture(1, { ...opening, accounts: { ...opening.accounts,
      [ids.bank]: { ...opening.accounts[ids.bank]!, ownerId: ids.household } } });
    const { selection, raw } = publishOrdinaryWithdrawal(f, `ordinary-cent-mismatch:${account}`, frontier);
    const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createSelectedRetirementCashParticipant(selection)] });
    try {
      const results = [runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" }),
        runReference({ compiled: kernel.executable, runContext: f.context })];
      for (const result of results) {
        expect(result.periods).toEqual([]);
        expect(result.diagnostics.map(diagnostic => diagnostic.code)).toContain("RETIREMENT_STALE_BALANCE");
        expect(result.state).toEqual(f.state);
      }
      const admitted = qualifyRetirementRecordedSource(raw, selection.operationId, f.context, selection.contentDigest);
      if (admitted.status !== "qualified") throw new Error("Expected a consistent original with a stale execution balance");
      const candidate = cloneAuthoritativeState(f.state);
      expect(() => applyRetirementDistributionAtomically(candidate, admitted.distribution, f.context))
        .toThrow(/independently confirmed retirement and BANK balances/);
      expect(candidate).toEqual(f.state);
    } finally { sources.delete(raw.sourceId); }
  });

  it("rejects unordered same-instant cross-domain BANK work before committing either event", () => {
    const opening = fixture().state;
    const f = fixture(1, { ...opening, accounts: { ...opening.accounts,
      [ids.bank]: { ...opening.accounts[ids.bank]!, ownerId: ids.household } } });
    const { selection, raw } = publishOrdinaryWithdrawal(f, "ordinary-bank-contention");
    const withdrawal = createSelectedRetirementCashParticipant(selection);
    const contender: HouseholdKernelParticipant = { id: "other-bank-work", version: "1", economicInputs: {},
      prepare: () => ({ id: "other-bank-work", operations: [{ descriptor: { id: "other-bank-work", domain: "cash_flow",
        operationClass: "cash_expense_settlement", sequencingInstant: selection.eventAt, dependsOn: [],
        resourceAccesses: [{ kind: "account_cash", accountId: ids.bank, mode: "consume" }], traceRefs: [] },
        execute: candidate => ({ ...candidate, facts: {} }) }] }) };
    try {
      for (const participants of [[withdrawal, contender], [contender, withdrawal]]) {
        const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants });
        const result = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
        expect(result.periods).toEqual([]);
        expect(result.diagnostics.map(diagnostic => diagnostic.code)).toContain("HOUSEHOLD_CONTENTION_UNRESOLVED");
        expect(result.state).toEqual(f.state);
      }
    } finally { sources.delete(raw.sourceId); }
  });

  it("refuses a sourced withholding instruction that differs by one cent from the remittance confirmation", () => {
    const opening = fixture().state;
    const f = fixture(1, { ...opening, accounts: { ...opening.accounts,
      [ids.bank]: { ...opening.accounts[ids.bank]!, ownerId: ids.household } } });
    const { selection, raw } = publishOrdinaryWithdrawal(f, "ordinary-withholding-cent-mismatch", {
      withholding: "19.81", confirmedWithholding: "19.80",
    });
    const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createSelectedRetirementCashParticipant(selection)] });
    try {
      expect(() => runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" }))
        .toThrow(/original must qualify for the supported ordinary liquid cash distribution/);
      expect(f.state.accounts[ids.ira]?.cash).toEqual(money("1000"));
      expect(f.state.accounts[ids.bank]?.cash).toEqual(money("200"));
      expect(f.state.retirementDistributionAllocations).toBeUndefined();
    } finally { sources.delete(raw.sourceId); }
  });

  it("commits a quiet month before the elected event and a single credit in its actual tax year", () => {
    const opening = fixture().state;
    const f = fixture(3, { ...opening, accounts: { ...opening.accounts,
      [ids.bank]: { ...opening.accounts[ids.bank]!, ownerId: ids.household } } }, "2026-11");
    const context = { ...f.context, asOf: instant("2026-12-28T00:00:00.000Z"), dataCutoff: instant("2026-12-28T00:00:00.000Z") };
    const { selection, raw } = publishOrdinaryWithdrawal({ ...f, context, period: f.kernel.horizon.periods[1]! }, "ordinary-year-frontier");
    const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createSelectedRetirementCashParticipant(selection)] });
    try {
      const result = runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" });
      const reference = runReference({ compiled: kernel.executable, runContext: context });
      expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(3);
      expect(result.periods.map(period => period.transactions.length)).toEqual([0, 1, 0]);
      expect(result.periods.map(period => period.transactions)).toEqual(reference.periods.map(period => period.transactions));
      expect(result.state).toEqual(reference.state);
      expect(result.state.positions[taxBalanceIds("US:FEDERAL", "2026").creditPositionId]?.carryingValue).toEqual(money("19.81"));
      expect(result.state.positions[taxBalanceIds("US:FEDERAL", "2027").creditPositionId]).toBeUndefined();
    } finally { sources.delete(raw.sourceId); }
  });

  it.each([1, 12, 24])("keeps one pinned original through a %i-month application forecast and portable replay", months => {
    const { model, request, raw } = ordinaryHouseholdModel(months);
    const baseline: ForecastWorkerRequest = { operation: "baseline_forecast", model, request, requestId: 1,
      fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: {
        runId: request.runIdentity, dataClassification: "synthetic", executionLocation: "browser_worker", cacheState: "miss", modelCounts: {},
      } };
    const directory = mkdtempSync(join(tmpdir(), "pfm-ordinary-retirement-"));
    try {
      const response = executeForecastWorkerRequest(baseline, { now: () => 0 });
      expect(response.outcome, JSON.stringify(response)).toBe("result");
      if (response.outcome !== "result" || !("scope" in response.result) || response.result.status === "unavailable")
        throw new Error(JSON.stringify(response));
      const { points, diagnosticCatalogs } = response.result;
      expect(points, JSON.stringify(response.result.diagnostics)).toHaveLength(months);
      expect(points[0]!.netWorth.amount).toBe("1200");
      expect(response.result.requiresRetirementCashSourceObservation).toBe(true);
      const basis = householdEvidenceProof(points)!;
      expect(basis.encoded).not.toContain("Synthetic evidence only; not statutory law");
      for (const field of ["sourceCashBefore", "complete_external_reservations", "priorOperationIds"])
        expect(basis.encoded).not.toContain(field);
      const evidenceAt = (startIndex: number): EvidenceWorkerRequest => {
        const point = points[startIndex]!;
        const fingerprint = point.traceRefs.find(ref => ref.replayArtifact !== undefined)?.traceId;
        if (fingerprint === undefined) throw new Error("Missing replay trace on selected month");
        return { operation: "monthly_evidence", requestId: 2, fingerprint, startIndex, liabilityId: "", points: [point],
          source: { model, basis, ...(diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs }) } };
      };
      const evidence = evidenceAt(0);
      const expected = [{ gross: "497.63", net: "477.82", withholding: "19.81" }];
      const warm = executeForecastWorkerRequest(evidence, { now: () => 0 });
      expect(warm).toMatchObject({ outcome: "result", detail: { retirementDistributions: expected.map(value => expect.objectContaining(value)) } });
      const finalEvidence = months === 1 ? undefined : evidenceAt(months - 1);
      if (finalEvidence) {
        expect(executeForecastWorkerRequest(finalEvidence, { now: () => 0 })).toMatchObject({ outcome: "result", detail: { retirementDistributions: [] } });
      }
      const path = join(directory, "payload.json");
      // A fresh worker restores the transported evidence before receiving a
      // baseline. This exercises fresh monthly admission as well as baseline.
      const terminalRequest = finalEvidence === undefined ? [] : [{ ...finalEvidence, requestId: 3, source: undefined }];
      for (const mode of months === 1 ? ["present", "absent"] : ["present"]) {
        writeFileSync(path, JSON.stringify({ months, requests: [evidence, ...terminalRequest, baseline] }));
        const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
          fileURLToPath(new URL("./portableWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, PFM_RETIREMENT_CASH_TEST_PAYLOAD: path, PFM_ORDINARY_RETIREMENT_WORKER: mode } });
        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
        expect(child.stdout.trim(), child.stderr).not.toBe("");
        const responses = JSON.parse(child.stdout);
        if (mode === "present") {
          expect(responses.filter((event: { outcome: string }) => event.outcome !== "progress")).toMatchObject([
            { outcome: "result", startIndex: 0, detail: { retirementDistributions: expected.map(value => expect.objectContaining(value)) } },
            ...(finalEvidence === undefined ? [] : [{ outcome: "result", startIndex: months - 1, detail: { retirementDistributions: [] } }]),
            { outcome: "result", result: { requiresRetirementCashSourceObservation: true } },
          ]);
        } else expect(responses).toMatchObject([{ outcome: "error" },
          { outcome: "result", result: { status: "unavailable", diagnostics: [expect.objectContaining({ code: "RETIREMENT_SOURCE_UNAVAILABLE" })] } }]);
      }
      if (months !== 1) return;
      const phases: string[] = [];
      const revoked = executeForecastWorkerRequest(evidence, { now: () => 0 }, event => {
        if (event.outcome !== "progress") return;
        phases.push(event.phase);
        if (event.phase === "source_bound") sources.delete(raw.sourceId);
      });
      expect(phases).toContain("source_bound");
      expect(phases).not.toContain("projected");
      expect(revoked).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
      sources.set(raw.sourceId, raw);
      const latePhases: string[] = [];
      const changedAtRelease = executeForecastWorkerRequest(evidence, { now: () => 0 }, event => {
        if (event.outcome !== "progress") return;
        latePhases.push(event.phase);
        if (event.phase === "projected") sources.set(raw.sourceId, { ...raw, sourceVersion: "withdrawn" });
      });
      expect(latePhases).toContain("projected");
      expect(changedAtRelease).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
    } finally {
      rmSync(directory, { recursive: true, force: true });
      sources.delete(raw.sourceId);
    }
  }, 40_000);
});

// Independent pre-migration normalization, retained to verify the original proof.
const originalWitness = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(originalWitness).sort((a, b) => {
    const left = canonicalSerialize(a), right = canonicalSerialize(b); return left < right ? -1 : left > right ? 1 : 0;
  });
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, originalWitness(v)]));
  return value;
};

describe("P3 complete-original retirement references", () => {
  it("pins the complete original, canonicalizes independent evidence and emits no raw catalog", () => {
    const f = fixture(), p = funded(f, "pin", ["500", "200"]);
    const participant = createRetirementCashParticipant(p.cash);
    const config = participant.economicInputs as FundedRetirementCashReferences;
    expect(participant.portableCodec).toBe("d2-retirement-cash/v3");
    expect(config.plans[0]!.contentDigest).toBe(`retirement-raw/v2:sha256:${sha256(canonicalSerialize(originalWitness(p.raw)))}`);
    expect(retirementRawSourceDigest({ ...p.raw, availability: [...p.raw.availability].reverse(),
      cash: { ...p.raw.cash, confirmations: [...p.raw.cash.confirmations].reverse() } })).toBe(retirementRawSourceDigest(p.raw));
    const encoded = canonicalSerialize(portableHouseholdParticipant(participant));
    for (const marker of ["withdrawals", "grossAmount", "factors", "priorValue", "sourcePublication", "bankCashBefore"])
      expect(encoded).not.toContain(marker);
    const duplicate = { ...config, plans: [...config.plans, config.plans[0]!] };
    expect(() => createReferencedRetirementCashParticipant(duplicate)).toThrow("Distinct dated events");
    expect(() => createReferencedRetirementCashParticipant({ ...config, horizon: { ...config.horizon, end: config.horizon.start } })).toThrow();
    const out = runHouseholdKernel({ kernel: attachRetirementCash(f.kernel, p.cash).kernel, runContext: f.context, resultTier: "detail" });
    expect(out.periods, JSON.stringify(out.diagnostics)).toHaveLength(1);
    expect(out.state.accounts[ids.ira]!.cash.equals(money("300"))).toBe(true);
    expect(out.state.accounts[ids.bank]!.cash.equals(money("900"))).toBe(true);
    const records = Object.values(out.state.retirementDistributionAllocations!);
    expect(records.map(d => d.source.ruleVersion)).toEqual([config.plans[0]!.contentDigest, config.plans[0]!.contentDigest]);
    expect(records.every(d => !d.sourceEvidenceFingerprint.includes("withdrawals"))).toBe(true);
    expect(evaluateFundedRmdSatisfaction({ ...config.annualSource, horizon: config.horizon }, out.state, f.context, f.context.simulationEnd)
      .annual!.obligations[0]!.satisfied.equals(money("700"))).toBe(true);
  });

  it.each(["cent", "approval", "cash", "prior", "late", "version", "owner", "withdrawn"])("does not post from a changed full original: %s", mode => {
    const f = fixture(), p = funded(f, `changed:${mode}`), kernel = attachRetirementCash(f.kernel, p.cash).kernel;
    const participant = kernel.executable.participants![0]!, config = participant.economicInputs as FundedRetirementCashReferences;
    let raw: RetirementRawSource = p.raw;
    if (mode === "cent") {
      const withdrawals = { ...raw.cash.withdrawals, requests: raw.cash.withdrawals.requests.map(r => ({ ...r,
        grossAmount: money("500.01"), authorization: { ...r.authorization!, grossAmount: money("500.01") } })) };
      raw = { ...raw, cash: { ...raw.cash, withdrawals }, binding: { ...raw.binding, withdrawals } };
    }
    if (mode === "approval") raw = { ...raw, binding: { ...raw.binding, allocations: raw.binding.allocations.map(({ approval: _approval, ...a }) => a) } };
    if (mode === "cash") raw = { ...raw, cash: { ...raw.cash, confirmations: raw.cash.confirmations.map(q => ({ ...q, sourceCashBefore: money("999.99") })) } };
    if (mode === "prior") raw = { ...raw, priorOperationIds: ["missing-original"] };
    if (mode === "late") raw = { ...raw, availability: raw.availability.map(a => ({ ...a, knownAt: instant("2026-06-15T00:00:00.001Z") })) };
    if (mode === "version") raw = { ...raw, sourceVersion: "v2" };
    if (mode === "owner") raw = { ...raw, cash: { ...raw.cash, members: raw.cash.members.map(m => ({ ...m, personId: ids.other })) } };
    if (mode === "withdrawn") sources.delete(raw.sourceId); else sources.set(raw.sourceId, raw);
    const out = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
    expect(out.periods).toEqual([]); expect(out.state).toEqual(f.state);
    expect(evaluateFundedRmdSatisfaction({ ...config.annualSource, horizon: config.horizon }, out.state, f.context, f.context.simulationEnd).coverage).toBe("incomplete");
  });

  it("bounds configuration, receipt and artifact growth for 1/2/13 actual withdrawals without original marker strings", () => {
    const sizes = [1, 2, 13].map(count => {
      const f = fixture(), p = funded(f, `growth:${count}`, Array<string>(count).fill("50"));
      const marker = "UNIQUE_FULL_ORIGINAL_RETIREMENT_CATALOG_".repeat(256);
      const cash = { ...p.raw.cash, members: p.raw.cash.members.map(m => ({ ...m, source: { ...m.source, sourcePublication: marker } })) };
      const raw = { ...p.raw, cash }; sources.set(raw.sourceId, raw);
      const kernel = attachRetirementCash(f.kernel, { ...cash, fundedRmd: p.reference }).kernel;
      const out = runHouseholdKernel({ kernel, runContext: f.context });
      expect(out.periods, JSON.stringify(out.diagnostics)).toHaveLength(1);
      expect(Object.keys(out.state.retirementDistributionAllocations!)).toHaveLength(count);
      const config = canonicalSerialize(kernel.executable.participants![0]!.economicInputs);
      const receipts = canonicalSerialize(Object.values(out.state.retirementDistributionAllocations!));
      const artifact = createPortableHouseholdReplayArtifact(out);
      for (const value of [config, receipts, artifact.encoded]) expect(value).not.toContain("UNIQUE_FULL_ORIGINAL_RETIREMENT_CATALOG_");
      expect(Object.values(out.state.retirementDistributionAllocations!).every(d => d.source.ruleVersion.length === 89)).toBe(true);
      expect(replayHouseholdForecastWindow(restorePortableHouseholdReplayArtifact(JSON.parse(JSON.stringify(artifact))), f.period).state).toEqual(out.state);
      return { config: config.length, receipts: receipts.length, artifact: artifact.encoded.length };
    });
    for (const field of ["config", "receipts", "artifact"] as const) {
      expect(sizes[1]![field]).toBeLessThan(sizes[0]![field] * 3);
      expect(sizes[2]![field]).toBeLessThan(sizes[0]![field] * 16);
    }
  }, 45_000); // 13 original-funded events + portable replay require bounded cold-run headroom.

  it("requalifies legacy June and compact July together without rewriting the paid June journal", () => {
    const june = fixture(), first = funded(june, "mixed:june");
    const legacy = restoreHouseholdParticipant({ id: "d2_retirement_cash", version: "funded-account-rmd/v1",
      codec: "d2-retirement-cash/v1", economicInputs: first.cash });
    const paid = runHouseholdKernel({ kernel: applyHouseholdExecutionOverlay(june.kernel, { participants: [legacy] }), runContext: june.context });
    expect(paid.periods).toHaveLength(1);
    const old = Object.values(paid.state.retirementDistributionAllocations!)[0]!;
    const originalProof = canonicalSerialize(paid.state.d2PostedTransactions![old.transactionId]);
    const july = fixture(1, paid.state, "2026-07"), next = funded(july, "mixed:july", ["200"]);
    const r = first.raw.cash.withdrawals.requests[0]!, a = first.raw.binding.allocations[0]!;
    const withdrawals = { ...next.raw.cash.withdrawals,
      cash: next.raw.cash.withdrawals.cash.map(c => ({ ...c, liquidity: { ...c.liquidity!, available: money("500") } })),
      usage: { ...next.raw.cash.withdrawals.usage, operationIds: [r.operationId], withdrawalIds: [r.withdrawalId],
        authorizationIds: [r.authorization!.id, ...r.withholding!.instructions.map(w => w.authorizationId)] } };
    const cash = { ...next.raw.cash, withdrawals, confirmations: next.raw.cash.confirmations.map(q => ({ ...q,
      sourceCashBefore: money("500"), bankCashBefore: money("700") })) };
    const raw = { ...next.raw, cash, priorOperationIds: [r.operationId], binding: { ...next.raw.binding, withdrawals,
      usage: { ...next.raw.binding.usage, allocationIds: [a.allocationId], approvalIds: [a.approval!.id] } } };
    sources.set(raw.sourceId, raw);
    const kernel = attachRetirementCash(july.kernel, { ...cash, fundedRmd: next.reference }).kernel;
    const out = runHouseholdKernel({ kernel, runContext: july.context });
    expect(out.periods, JSON.stringify(out.diagnostics)).toHaveLength(1);
    expect(out.state.accounts[ids.ira]!.cash.equals(money("300"))).toBe(true);
    expect(out.state.accounts[ids.bank]!.cash.equals(money("900"))).toBe(true);
    expect(out.state.retirementDistributionAllocations![old.transactionId]).toEqual(old);
    expect(canonicalSerialize(out.state.d2PostedTransactions![old.transactionId])).toBe(originalProof);
    expect(evaluateFundedRmdSatisfaction(next.reference, out.state, july.context, july.context.simulationEnd)
      .annual!.obligations[0]!.satisfied.equals(money("700"))).toBe(true);
    sources.delete(first.raw.sourceId);
    expect(evaluateFundedRmdSatisfaction(next.reference, out.state, july.context, july.context.simulationEnd).coverage).toBe("incomplete");
    expect(out.state.accounts[ids.bank]!.cash.equals(money("900"))).toBe(true);
    sources.set(first.raw.sourceId, first.raw);
    // Reusing the paid legacy operation under v3 cannot silently replace its
    // legacy receipt key or journal. Preserve the original paid cash frontier.
    const conflict = runHouseholdKernel({ kernel: attachRetirementCash(fixture(1, paid.state).kernel, first.cash).kernel, runContext: june.context });
    expect(conflict.periods).toEqual([]); expect(conflict.state).toEqual(paid.state);
  });

  it.each([1, 2])("restores historical funded v%i with original economic/receipt proof in a fresh process", version => {
    const f = fixture(13), p = funded(f, `legacy-v${version}`, ["700"]);
    const participant = restoreHouseholdParticipant({ id: "d2_retirement_cash", version: `funded-account-rmd/v${version}`,
      codec: `d2-retirement-cash/v${version}`, economicInputs: version === 1 ? p.cash
        : { plans: [p.cash], annualSource: p.reference, horizon: p.reference.horizon } });
    const out = runHouseholdKernel({ kernel: applyHouseholdExecutionOverlay(f.kernel, { participants: [participant] }), runContext: f.context });
    expect(out.periods, JSON.stringify(out.diagnostics)).toHaveLength(13);
    const record = Object.values(out.state.retirementDistributionAllocations!)[0]!;
    expect(record.source.ruleVersion).toBe(canonicalSerialize(originalWitness(p.raw)));
    expect(record.gross.equals(money("700"))).toBe(true);
    expect(record.transactionId).toBe(`withdraw:legacy-v${version}:0`);
    expect(record.originalPostingProofId).toBe(record.transactionId);
    expect(record.allocations[0]!.amount.equals(money("700"))).toBe(true);
    expect(out.state.accounts[ids.ira]!.cash.equals(money("300"))).toBe(true);
    expect(out.state.accounts[ids.bank]!.cash.equals(money("900"))).toBe(true);
    expect(qualifyRetirementRecordedSource(p.raw, record.operationId, f.context, record.source.ruleVersion).status).toBe("qualified");
    const artifact = createPortableHouseholdReplayArtifact(out), selected = out.periods.at(-1)!.period;
    const expected = replayHouseholdForecastWindow(out, selected);
    const directory = mkdtempSync(join(tmpdir(), "pfm-legacy-retirement-"));
    try {
      const path = join(directory, "payload.json");
      writeFileSync(path, JSON.stringify({ artifact, selected, fundedPlan: { months: 13, label: `legacy-v${version}`, amounts: ["700"] } }));
      const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("./portableWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, PFM_RETIREMENT_CASH_TEST_PAYLOAD: path } });
      expect(child.error).toBeUndefined(); expect(child.status, child.stderr).toBe(0);
      const restored = JSON.parse(child.stdout);
      expect(restored.state).toBe(canonicalSerialize(expected.state)); expect(restored.periods).toBe(canonicalSerialize(expected.periods));
      expect(restored.satisfaction.satisfied).toEqual([canonicalSerialize(money("700"))]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  // One bounded cold source reinstall per historical codec; no stress forecast.
  }, 40_000);
});
