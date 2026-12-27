import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { domainId } from "../../../../src/identity/index.js";
import { createRunContext, canonicalSerialize } from "../../../../src/simulation/run.js";
import { Money, USD, money } from "../../../../src/values/index.js";
import { applyIraConversionAtomically, createAuthoritativeState } from "../../../../src/state/index.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { compileHouseholdKernelForRun } from "../../../../src/application/householdProjection.js";
import { runCompiledHouseholdProjection } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { iraConversionDigest } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversion.js";
import { qualifyHealthPremiumBankRoute, qualifyHouseholdBankRoute } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { instant } from "../../../../src/time/index.js";
import type { ConversionRole } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversionSelection.js";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerRequest, ForecastWorkerResponse } from "../../../../ui/forecast/protocol.js";
import { backdoorModel, conversionBooks, conversionModel, iraOriginalReads, regularIraBankBooks, regularIraBankReads,
  regularIraBankWithdrawalAtRead, regularIraBooks } from "./conversionFixture.js";

describe("Original direct liquid IRA conversion", () => {
  it.each([{ deductible: undefined, expected: "0" }, { deductible: "7.19", expected: "7.19" }])(
    "uses regular room only for the signed BANK step of a two-step backdoor with $expected deductible", ({ deductible, expected }) => {
    const { model, request, run, contribution, selection } = backdoorModel(1, deductible);
    const context = createRunContext({ ...run, baseCurrency: USD });
    const book = regularIraBooks.get(run.runId)!;
    try {
      const compiled = compileHouseholdKernelForRun(model, request.compiler, context);
      if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled));
      const input = { compiled: compiled.value.executable, runContext: context };
      const actual = runCompiledHouseholdProjection(input), oracle = reference(input);
      expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
      expect(actual.periods[0]!.transactions).toEqual(oracle.periods[0]!.transactions);
      expect(actual.state).toEqual(oracle.state);
      expect(actual.periods[0]!.transactions.map(tx => tx.type)).toEqual(["ira_nondeductible_cash_contribution", "ira_roth_conversion_direct"]);
      expect(actual.state.accounts[contribution.sourceAccountId]!.cash).toEqual(money("26.83"));
      expect(actual.state.accounts[selection.sourceAccountId]!.cash).toEqual(money("397.01"));
      expect(actual.state.accounts[selection.destinationAccountId]!.cash).toEqual(money("526.50"));
      expect(Object.values(actual.state.contributions ?? {})).toMatchObject([{ id: contribution.operationId, amount: money("23.18"),
        eligibleDeduction: money(expected), buckets: [
          { identity: `person:${selection.personId}:ira_shared:2026`, annualLimit: money("70.02"), usedBefore: money("0") },
          { identity: `person:${selection.personId}:ira_compensation:2026`, amount: money("23.18") },
        ] }]);
      expect(actual.periods[0]!.statements.income).toEqual(money("0"));
      const failed = createAuthoritativeState(compiled.value.executable.reconciledOpeningState);
      failed.accounts[contribution.sourceAccountId]!.cash = money("50.00");
      const before = canonicalSerialize(failed);
      expect(() => applyIraConversionAtomically(failed, contribution, context)).toThrow(/exact owned custody cash/);
      expect(canonicalSerialize(failed)).toBe(before);
      regularIraBooks.set(run.runId, { ...book, compensation: { ...book.compensation, status: "withdrawn" } });
      expect(() => applyIraConversionAtomically(failed, contribution, context)).toThrow(/independent eligible compensation/);
      expect(canonicalSerialize(failed)).toBe(before);
    } finally { regularIraBankBooks.delete(run.runId); regularIraBooks.delete(run.runId); conversionBooks.delete(run.runId); }
  });

  it.each(["missing BANK", "wrong direction", "wrong owner", "wrong event", "one cent short", "revoked",
    "revised", "withdrawn during commit"] as const)("rejects regular IRA funding with %s", variant => {
    const { model, request, run, contribution } = backdoorModel();
    const context = createRunContext({ ...run, baseCurrency: USD });
    try {
      const compiled = compileHouseholdKernelForRun(model, request.compiler, context);
      if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled));
      const state = createAuthoritativeState(compiled.value.executable.reconciledOpeningState);
      const before = canonicalSerialize(state);
      const originals = regularIraBankBooks.get(run.runId)!;
      const permission = originals.find(o => o.kind === "permission")!;
      const changedAt = instant("2026-01-20T00:00:00.000Z");
      switch (variant) {
        case "missing BANK": regularIraBankBooks.delete(run.runId); break;
        case "wrong direction":
          regularIraBankBooks.set(run.runId, originals.map(o => o.kind === "permission" ? { ...o, direction: "credit" } : o));
          break;
        case "wrong owner":
          regularIraBankBooks.set(run.runId, originals.map(o => o.kind === "account" ? { ...o, owner: { kind: "person", id: "other" } } : o));
          break;
        case "wrong event":
        case "one cent short": {
          const debit = permission.regularIraDebit!;
          const regularIraDebit = variant === "wrong event" ? { ...debit, eventId: "other" } :
            { ...debit, gross: { ...debit.gross, amount: "23.17" } };
          regularIraBankBooks.set(run.runId, originals.map(o => o.kind === "permission" ? { ...o, regularIraDebit } : o));
          break;
        }
        case "revoked":
        case "revised":
          regularIraBankBooks.set(run.runId, [...originals, { ...permission, revisionId: "2",
            publishedAt: changedAt, knownAt: changedAt, status: variant === "revoked" ? "revoked" : "active" }]);
          break;
        case "withdrawn during commit":
          regularIraBankWithdrawalAtRead.set(run.runId, regularIraBankReads.get(run.runId)! + 2);
          break;
      }
      const code = variant === "revised" ? "IRA_REGULAR_BANK_FUNDING_CHANGED" : "HOUSEHOLD_BANK_ORIGINAL_NOT_ADMITTED";
      expect(() => applyIraConversionAtomically(state, contribution, context))
        .toThrow(expect.objectContaining({ issues: [expect.objectContaining({ code })] }));
      expect(canonicalSerialize(state)).toBe(before);
    } finally {
      regularIraBankWithdrawalAtRead.delete(run.runId);
      regularIraBankBooks.delete(run.runId);
      regularIraBooks.delete(run.runId);
      conversionBooks.delete(run.runId);
    }
  });

  it("confines the BANK permission to the signed IRA debit and prevents a second posting", () => {
    const { model, request, run, contribution, bankContext } = backdoorModel();
    const context = createRunContext({ ...run, baseCurrency: USD });
    const { bankFunding, ...unpinned } = contribution;
    const { publisherId, sourceId } = bankFunding;
    try {
      expect(() => qualifyHouseholdBankRoute(publisherId, sourceId, bankContext)).toThrow(/HOUSEHOLD_BANK_ORIGINAL_NOT_ADMITTED/);
      expect(() => qualifyHealthPremiumBankRoute(publisherId, sourceId, bankContext)).toThrow(/HOUSEHOLD_BANK_ORIGINAL_NOT_ADMITTED/);
      const compiled = compileHouseholdKernelForRun(model, request.compiler, context);
      if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled));
      const state = createAuthoritativeState(compiled.value.executable.reconciledOpeningState);
      expect(() => applyIraConversionAtomically(state, unpinned, context))
        .toThrow(expect.objectContaining({ issues: [expect.objectContaining({ code: "IRA_REGULAR_BANK_FUNDING_INCOMPLETE" })] }));
      const originals = regularIraBankBooks.get(run.runId)!;
      regularIraBankBooks.set(run.runId, originals.map(o => {
        if (o.kind !== "permission") return o;
        const { regularIraDebit: _scope, ...generic } = o;
        return generic;
      }));
      expect(() => applyIraConversionAtomically(state, contribution, context)).toThrow(/HOUSEHOLD_BANK_ORIGINAL_NOT_ADMITTED/);
      regularIraBankBooks.set(run.runId, originals);
      const posted = applyIraConversionAtomically(state, contribution, context);
      expect(state.d2PostedTransactions?.[posted.id]?.registration)
        .toMatchObject({ bankAccountId: contribution.sourceAccountId, conversion: { selection: { bankFunding } } });
      const committed = canonicalSerialize(state);
      expect(() => applyIraConversionAtomically(state, contribution, context)).toThrow();
      expect(canonicalSerialize(state)).toBe(committed);
      regularIraBankBooks.delete(run.runId);
      expect(() => createAuthoritativeState(state)).toThrow(/HOUSEHOLD_BANK_ORIGINAL_NOT_ADMITTED/);
    } finally { regularIraBankBooks.delete(run.runId); regularIraBooks.delete(run.runId); conversionBooks.delete(run.runId); }
  });

  it("moves the signed gross, leaves regular IRA room alone and blocks stale custody", () => {
    const { run, selection } = conversionModel();
    const from = domainId("account", selection.sourceAccountId), to = domainId("account", selection.destinationAccountId);
    const ownerId = domainId("person", selection.personId);
    const context = createRunContext({ ...run, baseCurrency: USD });
    const open = () => createAuthoritativeState({ accounts: {
      [from]: { id: from, ownerId, kind: "retirement", cash: money("800.20") },
      [to]: { id: to, ownerId, kind: "retirement", cash: money("100.13") },
    } });
    try {
      const state = open(), tx = applyIraConversionAtomically(state, selection, context);
      expect(tx.type).toBe("ira_roth_conversion_direct");
      expect(state.accounts[from]!.cash).toEqual(money("373.83"));
      expect(state.accounts[to]!.cash).toEqual(money("526.50"));
      expect(state.contributions).toBeUndefined();
      expect(tx.legs.reduce((total, leg) => total.plus(leg.posting === "debit" ? leg.amount : leg.amount.negated()), Money.zero(USD))).toEqual(money("0"));
      expect(canonicalSerialize(createAuthoritativeState(state))).toBe(canonicalSerialize(state));
      const stale = open(); stale.accounts[to]!.cash = money("100.12");
      const before = canonicalSerialize(stale);
      expect(() => applyIraConversionAtomically(stale, selection, context)).toThrow(/recipient balances/);
      expect(canonicalSerialize(stale)).toBe(before);
      conversionBooks.delete(run.runId);
      expect(() => createAuthoritativeState(state)).toThrow(/independently authenticated originals/);
    } finally { conversionBooks.delete(run.runId); }
  });

  it("moves a separately permitted partial Traditional rollover without taking regular room or creating a conversion", () => {
    const { run, selection, book } = conversionModel(1, false);
    const movement = "direct_traditional_rollover" as const;
    const annualContext = createRunContext({ ...run, baseCurrency: USD });
    const scopeFor = (role: ConversionRole) => ({ ...book[role].scope, movement });
    const originals = { custody: { ...book.custody, scope: scopeFor("custody"), payload: { ...book.custody.payload, destinationFamily: "traditional_ira" as const } },
      instruction: { ...book.instruction, scope: scopeFor("instruction"), payload: { ...book.instruction.payload, gross: money("126.37") } },
      permission: { ...book.permission, scope: scopeFor("permission"), payload: { ...book.permission.payload, rolloverTreatment: "preserve_person_year_traditional_ira_basis" as const } },
      history: { ...book.history, scope: scopeFor("history"), payload: { ...book.history.payload, coverage: "complete_person_year_traditional_rollovers" as const } } };
    const authorized = { ...selection, movement, originals: {
      custody: { ...selection.originals.custody, digest: iraConversionDigest(originals.custody) },
      instruction: { ...selection.originals.instruction, digest: iraConversionDigest(originals.instruction) },
      permission: { ...selection.originals.permission, digest: iraConversionDigest(originals.permission) },
      history: { ...selection.originals.history, digest: iraConversionDigest(originals.history) },
    } };
    const ownerId = domainId("person", selection.personId), from = domainId("account", selection.sourceAccountId);
    const to = domainId("account", selection.destinationAccountId);
    const opened = () => createAuthoritativeState({ accounts: {
      [from]: { id: from, ownerId, kind: "retirement", cash: money("800.20") },
      [to]: { id: to, ownerId, kind: "retirement", cash: money("100.13") },
    } });
    try {
      conversionBooks.set(run.runId, originals);
      const state = opened(), journal = applyIraConversionAtomically(state, authorized, annualContext);
      expect(journal.type).toBe("ira_traditional_rollover_direct");
      expect(state.accounts[from]!.cash).toEqual(money("673.83"));
      expect(state.accounts[to]!.cash).toEqual(money("226.50"));
      expect(state.contributions).toBeUndefined();
      expect(state.d2PostedTransactions?.[journal.id]?.registration).toMatchObject({ conversion: { characterization: "traditional_ira_basis_continuity" } });
      expect(canonicalSerialize(createAuthoritativeState(state))).toBe(canonicalSerialize(state));
      conversionBooks.set(run.runId, { ...originals, permission: { ...originals.permission, status: "withdrawn" } });
      const denied = opened(), before = canonicalSerialize(denied);
      expect(() => applyIraConversionAtomically(denied, authorized, annualContext)).toThrow(/independently authenticated originals for permission/);
      expect(canonicalSerialize(denied)).toBe(before);
    } finally { conversionBooks.delete(run.runId); }
  });

  it("reports only the qualified movement through ordinary forecast and fresh monthly replay", () => {
    const { model, request, run } = backdoorModel(12);
    const baseline: ForecastWorkerRequest = { operation: "baseline_forecast", requestId: 1, model, request,
      fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: {
        runId: request.runIdentity, dataClassification: "synthetic", executionLocation: "browser_worker", cacheState: "miss", modelCounts: {},
      } };
    const directory = mkdtempSync(join(tmpdir(), "pfm-ira-conversion-"));
    try {
      const response = executeForecastWorkerRequest(baseline, { now: () => 0 });
      if (response.outcome !== "result" || !("scope" in response.result) || response.result.status === "unavailable") throw new Error(JSON.stringify(response));
      expect(response.result.points).toHaveLength(12);
      expect(response.result.points[0]!.netWorth.amount).toBe("950.34");
      const point = response.result.points[0]!, basis = householdEvidenceProof(response.result.points)!;
      const fingerprint = point.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
      const evidence: EvidenceWorkerRequest = { operation: "monthly_evidence", requestId: 2, fingerprint, startIndex: 0, liabilityId: "", points: [point],
        source: { basis, model, ...(response.result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: response.result.diagnosticCatalogs }) } };
      const expected = { outcome: "result", detail: {
        iraConversions: [expect.objectContaining({ gross: "426.37", characterization: "annual_closeout_required" })],
        iraContributions: [expect.objectContaining({ amount: "23.18", basisAdded: "23.18",
          annual: { maximum: "100.04", compensationMaximum: "70.02", used: "0" },
          characterization: "nondeductible_basis_addition" })],
        income: "0",
      } };
      expect(executeForecastWorkerRequest(evidence, { now: () => 0 })).toMatchObject(expected);
      const file = join(directory, "payload.json");
      writeFileSync(file, JSON.stringify({ months: 12, family: "ira_backdoor", revokeOnProjectedRequestId: 3,
        requests: [evidence, baseline, { ...evidence, requestId: 3 }] }));
      const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("../retirementCash/portableWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, PFM_RETIREMENT_CASH_TEST_PAYLOAD: file, PFM_ORDINARY_RETIREMENT_WORKER: "present" } });
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout.trim(), child.stderr).not.toBe("");
      const replies: (EvidenceWorkerResponse | ForecastWorkerResponse)[] = JSON.parse(child.stdout);
      const progress = replies.filter((reply): reply is Extract<EvidenceWorkerResponse, { outcome: "progress" }> =>
        reply.outcome === "progress" && reply.requestId === evidence.requestId);
      expect(progress.every(reply => reply.operation === "monthly_evidence" && reply.requestId === evidence.requestId)).toBe(true);
      const phases = progress.map(reply => reply.phase);
      expect(phases.filter(phase => ["received", "source_bound", "restored", "projected"].includes(phase)))
        .toEqual(["received", "source_bound", "restored", "projected"]);
      expect(progress.find(reply => reply.phase === "source_bound")).toMatchObject({ ownership: "transported_source" });
      expect(progress.at(-1)).toMatchObject({ phase: "projected", sourceIdentityMatched: true });
      expect(replies.filter(reply => reply.outcome !== "progress")).toMatchObject([
        { ...expected, operation: "monthly_evidence", requestId: 2, sourceIdentityMatched: true },
        { operation: "baseline_forecast", requestId: 1, outcome: "result", result: { requiresRetirementCashSourceObservation: true } },
        { operation: "monthly_evidence", requestId: 3, outcome: "error", sourceIdentityMatched: false },
      ]);
      expect(replies.at(-2)).toMatchObject({ requestId: 3, outcome: "progress", phase: "projected" });
      expect(replies.at(-1)).toMatchObject({ requestId: 3, outcome: "error" });
      let withdrawn = false;
      const denied = executeForecastWorkerRequest(evidence, { now: () => 0 }, reply => {
        if (reply.outcome === "progress" && reply.phase === "projected") withdrawn = conversionBooks.delete(run.runId);
      });
      expect(withdrawn).toBe(true);
      expect(denied).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
    } finally {
      conversionBooks.delete(run.runId);
      regularIraBooks.delete(run.runId);
      regularIraBankBooks.delete(run.runId);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 40_000);

  it("keeps the two dated originals compact as the forecast extends from 1 to 12 to 24 months", () => {
    const measured = [1, 12, 24].map(months => {
      const { model, request, run } = backdoorModel(months);
      iraOriginalReads.delete(run.runId);
      regularIraBankReads.delete(run.runId);
      try {
        const message: ForecastWorkerRequest = { operation: "baseline_forecast", requestId: 1, model, request,
          fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: {
            runId: request.runIdentity, dataClassification: "synthetic", executionLocation: "browser_worker", cacheState: "miss", modelCounts: {},
          } };
        const response = executeForecastWorkerRequest(message, { now: () => 0 });
        if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
        const { points } = response.result;
        const proof = householdEvidenceProof(points);
        expect(proof).toBeDefined();
        expect(points).toHaveLength(months);
        expect(points.every(point => householdEvidenceProof([point]) === proof && point.netWorth.amount === "950.34")).toBe(true);
        const originalBooks = [regularIraBooks.get(run.runId), conversionBooks.get(run.runId), regularIraBankBooks.get(run.runId)];
        return { proof: Buffer.byteLength(proof!.encoded), wire: serialize(response.result).byteLength,
          publisherReads: iraOriginalReads.get(run.runId) ?? 0, bankReads: regularIraBankReads.get(run.runId) ?? 0,
          publisherBooks: Buffer.byteLength(canonicalSerialize(originalBooks)) };
      } finally {
        regularIraBooks.delete(run.runId);
        conversionBooks.delete(run.runId);
        iraOriginalReads.delete(run.runId);
        regularIraBankBooks.delete(run.runId);
        regularIraBankReads.delete(run.runId);
      }
    });
    expect(measured[0]!.publisherReads).toBeGreaterThan(0);
    expect(measured[0]!.bankReads).toBeGreaterThan(0);
    for (const cost of ["proof", "wire", "publisherReads", "bankReads", "publisherBooks"] as const) {
      expect(measured[1]![cost]).toBeLessThanOrEqual(measured[0]![cost] * 12.5);
      expect(measured[2]![cost]).toBeLessThanOrEqual(measured[1]![cost] * 2.5);
    }
  });
});
