import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { domainId } from "../../../../src/identity/index.js";
import { createAuthoritativeState, applyEducationCashAtomically, applyEducationRothAtomically, applyIraConversionAtomically,
  observeAuthoritativeSourceHistory } from "../../../../src/state/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { createObligation } from "../../../../src/semantics/index.js";
import { claimId, recognitionId } from "../../../../src/semantics/identity.js";
import { money } from "../../../../src/values/index.js";
import { createEducationCashParticipant, qualifyEducationCash } from "../../../../src/simulation/d2/integration/retirementLifecycle/educationCash.js";
import { createEducationRothParticipant, qualifyEducationRoth } from "../../../../src/simulation/d2/integration/retirementLifecycle/educationRoth.js";
import { applyHouseholdExecutionOverlay, replayHouseholdForecastWindow, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { createPortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerRequest, ForecastWorkerResponse } from "../../../../ui/forecast/protocol.js";
import { replace } from "../../education/529/distributionOriginalBinding/fixtures.js";
import { fixture as createKernel, uuid } from "../retirementCash/scenario.js";
import { publishRegularIra, regularIraBankBooks, regularIraBooks } from "./conversionFixture.js";
import { bank, cashAfterRoth, cashBeforeRoth, cashBooks, child, educationCashAfterRothModel, holding, laterTrusteeTransfer, parent,
  roth, rothBooks, sibling, siblingRoth, source, trusteeTransfer, withdrawal } from "./educationFixture.js";

describe("Independently sourced 529 physical lifecycle", () => {
  it.each([{ kind: "qualified_distribution", taxable: "0" }, { kind: "nonqualified_distribution", taxable: "400.01" }] as const)(
    "commits literal basis and cash for $kind in optimized and reference execution", ({ kind, taxable }) => {
      const { document, f, selection } = withdrawal(kind);
      cashBooks.set(f.context.runId, document.ports);
      try {
        const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createEducationCashParticipant(selection)] });
        const actual = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
        const frozen = reference({ compiled: kernel.executable, runContext: f.context });
        expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
        expect(actual.state).toEqual(frozen.state);
        expect(actual.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
        expect(actual.state.accounts[source]!.cash).toEqual(money("1999.97"));
        expect(actual.state.accounts[bank]!.cash).toEqual(money("1050.04"));
        expect(actual.state.positions[holding]!.carryingValue).toEqual(money("7000"));
        expect(actual.periods[0]!.statements.income).toEqual(money("0"));
        expect(actual.periods[0]!.statements.expenses).toEqual(money("0"));
        expect(Object.values(actual.state.d2PostedTransactions ?? {})).toMatchObject([{ registration: { kind: "education_529_cash",
          education: { gross: money("1000.03"), basisRecovered: money("600.02"), federalTaxableEarnings: money(taxable) } } }]);
        expect(canonicalSerialize(createAuthoritativeState(actual.state))).toBe(canonicalSerialize(actual.state));
        expect(canonicalSerialize(actual.state)).not.toContain("RAW_ORIGINAL_MARKER");
        cashBooks.delete(f.context.runId);
        expect(() => observeAuthoritativeSourceHistory(actual.state, f.context)).toThrow();
      } finally { cashBooks.delete(f.context.runId); }
    });

  it("preserves its entire opening across a one-cent BANK mismatch and never reuses a committed claim", () => {
    const { document, f, selection } = withdrawal("qualified_distribution");
    cashBooks.set(f.context.runId, document.ports);
    try {
      const stale = createAuthoritativeState(f.state);
      stale.accounts[bank]!.cash = money("50.02");
      const original = canonicalSerialize(stale);
      expect(() => applyEducationCashAtomically(stale, selection, f.context)).toThrow(/cash frontier/);
      expect(canonicalSerialize(stale)).toBe(original);
      const committed = createAuthoritativeState(f.state);
      applyEducationCashAtomically(committed, selection, f.context);
      const prefix = canonicalSerialize(committed);
      expect(() => applyEducationCashAtomically(committed, selection, f.context)).toThrow();
      expect(canonicalSerialize(committed)).toBe(prefix);
    } finally { cashBooks.delete(f.context.runId); }
  });

  it("settles only the independently named, previously recognized institution payable", () => {
    const { document, f, selection } = withdrawal("qualified_distribution", true);
    const liability = domainId("liability", uuid(290)), recognized = recognitionId("tuition-recognition"), id = claimId("institution-claim-cash");
    const recognizedAt = instant("2026-01-01T00:00:00.000Z");
    const state = createAuthoritativeState({ ...f.state, liabilities: { [liability]: { id: liability, balance: money("2000.09") } },
      obligations: { [id]: createObligation({ id, category: "expense_payable", originatingRecognitionId: recognized, economicOwnerId: parent,
        balanceEntityId: liability, originalAmount: money("2000.09"), recognizedAt }) },
      identities: { ...f.state.identities, recognitionIds: [recognized] } });
    replace(document, "payment", original => ({ ...original, payload: { ...original.payload, entries: original.payload.entries.map(row => ({
      ...row, recognition: { ...row.recognition, status: "already_recognized" as const },
    })) } }));
    cashBooks.set(f.context.runId, document.ports);
    try {
      const configured = () => ({ ...selection, originals: document.binding.originals });
      const before = canonicalSerialize(state);
      expect(() => applyEducationCashAtomically(state, configured(), f.context)).toThrow(/canonical tuition payable/);
      expect(canonicalSerialize(state)).toBe(before);
      replace(document, "payment", original => ({ ...original, payload: { ...original.payload, entries: original.payload.entries.map(row => ({
        ...row, canonicalPayable: { liabilityId: liability, recognitionId: recognized },
      })) } }));
      const stale = createAuthoritativeState(state);
      stale.obligations[id] = { ...stale.obligations[id]!, outstandingAmount: money("2000.08") };
      const staleBefore = canonicalSerialize(stale);
      expect(() => applyEducationCashAtomically(stale, configured(), f.context)).toThrow(/payable frontier/);
      expect(canonicalSerialize(stale)).toBe(staleBefore);
      const short = createAuthoritativeState(state);
      short.accounts[source]!.cash = money("2999.99");
      const shortBefore = canonicalSerialize(short);
      expect(() => applyEducationCashAtomically(short, configured(), f.context)).toThrow(/plan cash frontier/);
      expect(canonicalSerialize(short)).toBe(shortBefore);
      let routeReads = 0;
      cashBooks.set(f.context.runId, { ...document.ports, route: (pin, cutoff) => {
        const original = document.ports.route!(pin, cutoff);
        return ++routeReads <= 2 || original === undefined ? original : { ...original, status: "withdrawn" };
      } });
      expect(() => applyEducationCashAtomically(state, configured(), f.context)).toThrow(/529 distribution original is incomplete/);
      expect(routeReads).toBeGreaterThan(2);
      expect(canonicalSerialize(state)).toBe(before);
      cashBooks.set(f.context.runId, document.ports);
      const opening = createKernel(1, state, "2026-01");
      const kernel = applyHouseholdExecutionOverlay(opening.kernel, { participants: [createEducationCashParticipant(configured())] });
      const actual = runHouseholdKernel({ kernel, runContext: opening.context, resultTier: "detail" });
      const frozen = reference({ compiled: kernel.executable, runContext: opening.context });
      expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
      expect(actual.state).toEqual(frozen.state);
      expect(actual.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
      expect(actual.periods[0]!.transactions.map(tx => tx.type)).toEqual(["education_529_institution_settlement"]);
      expect(actual.state.accounts[source]!.cash).toEqual(money("1999.97"));
      expect(actual.state.accounts[bank]!.cash).toEqual(money("50.01"));
      expect(actual.state.obligations[id]!.outstandingAmount).toEqual(money("1000.06"));
      expect(actual.state.liabilities[liability]!.balance).toEqual(money("1000.06"));
      expect(actual.periods[0]!.statements.expenses).toEqual(money("0"));
      expect(actual.state.identities.recognitionIds).toEqual([recognized]);
      expect(canonicalSerialize(createAuthoritativeState(actual.state))).toBe(canonicalSerialize(actual.state));
      const committed = createAuthoritativeState(actual.state);
      const prefix = canonicalSerialize(committed);
      expect(() => applyEducationCashAtomically(committed, configured(), opening.context)).toThrow();
      expect(canonicalSerialize(committed)).toBe(prefix);
      cashBooks.delete(f.context.runId);
      expect(() => observeAuthoritativeSourceHistory(actual.state, f.context)).toThrow(/trustee instruction/);
    } finally { cashBooks.delete(f.context.runId); }
  });

  it("credits the beneficiary Roth and records ordinary IRA room only with a signed eligible-lot transfer", () => {
    const { document, f, selection } = trusteeTransfer();
    rothBooks.set(f.context.runId, document.ports);
    try {
      const committed = createAuthoritativeState(f.state);
      const tx = applyEducationRothAtomically(committed, selection, f.context);
      expect(tx.type).toBe("education_529_roth_trustee_transfer");
      expect(committed.accounts[source]!.cash).toEqual(money("549.99"));
      expect(committed.accounts[roth]!.cash).toEqual(money("450.03"));
      expect(committed.accounts[bank]!.cash).toEqual(money("50.01"));
      expect(committed.contributions?.["transfer-physical"]).toMatchObject({ personId: child, amount: money("350.01"),
        buckets: [{ identity: `person:${child}:ira_shared:2026`, amount: money("350.01"), usedBefore: money("100.02") },
          { identity: `person:${child}:ira_compensation:2026`, amount: money("350.01"), remainingBefore: money("350.01") }] });
      expect(committed.d2PostedTransactions?.[tx.id]?.registration).toMatchObject({ kind: "education_529_roth",
        education: { basisRecovered: money("280"), gross: money("350.01") } });
      expect(canonicalSerialize(createAuthoritativeState(committed))).toBe(canonicalSerialize(committed));
      const stale = createAuthoritativeState(f.state);
      delete stale.contributions!["regular-physical"];
      const empty = canonicalSerialize(stale);
      expect(() => applyEducationRothAtomically(stale, selection, f.context)).toThrow(/person\/year IRA usage/);
      expect(canonicalSerialize(stale)).toBe(empty);
      for (const role of ["annual", "compensation"] as const) {
        const missing = { ...document.ports };
        delete missing[role];
        rothBooks.set(f.context.runId, missing);
        expect(() => applyEducationRothAtomically(createAuthoritativeState(f.state), selection, f.context)).toThrow(/INDEPENDENT_CAPACITY_REQUIRED/);
        expect(() => observeAuthoritativeSourceHistory(committed, f.context)).toThrow(/INDEPENDENT_CAPACITY_REQUIRED/);
      }
    } finally { rothBooks.delete(f.context.runId); }
  });

  it("requires continuity of the committed 529 plan before applying beneficiary IRA capacity", () => {
    const first = trusteeTransfer(1, false), { f } = first;
    const state = createAuthoritativeState({ ...f.state, accounts: { ...f.state.accounts,
      [siblingRoth]: { id: siblingRoth, ownerId: sibling, kind: "retirement", cash: money("11.22") },
    } });
    rothBooks.set(f.context.runId, first.document.ports);
    try {
      applyEducationRothAtomically(state, first.selection, f.context);
      const prefix = canonicalSerialize(state);
      for (const [change, failure] of [
        ["beneficiary", /authenticated continuity/], ["plan", /authenticated continuity/],
        ["provider", /authenticated continuity/], ["owner", /original owned plan/], ["basis", /changes a committed transfer/],
      ] as const) {
        const later = laterTrusteeTransfer(first, change);
        rothBooks.set(f.context.runId, later.ports);
        expect(qualifyEducationRoth(later.selection, f.context).posting.gross, change).toEqual(money("49.95"));
        expect(() => applyEducationRothAtomically(state, later.selection, f.context), change).toThrow(failure);
        expect(canonicalSerialize(state), change).toBe(prefix);
      }

      const later = laterTrusteeTransfer(first);
      rothBooks.set(f.context.runId, later.ports);
      const late = { ...later.selection, binding: { ...later.selection.binding,
        event: { ...later.selection.binding.event, knownAt: civilDate("2026-02-01") },
      } };
      expect(() => applyEducationRothAtomically(state, late, f.context)).toThrow(/admitted run, cutoff and horizon/);
      expect(canonicalSerialize(state)).toBe(prefix);

      let planReads = 0;
      rothBooks.set(f.context.runId, { ...later.ports, plan: pin => {
        if (pin.sourceId === later.originals.plan.sourceId && ++planReads > 2)
          return { ...later.originals.plan, status: "withdrawn" };
        return later.ports.plan(pin);
      } });
      expect(() => applyEducationRothAtomically(state, later.selection, f.context)).toThrow(/ORIGINAL_UNAVAILABLE/);
      expect(planReads).toBeGreaterThan(2);
      expect(canonicalSerialize(state)).toBe(prefix);

      rothBooks.set(f.context.runId, later.ports);
      const uncommitted = createAuthoritativeState(state);
      uncommitted.accounts[source]!.cash = money("549.98");
      const stale = canonicalSerialize(uncommitted);
      expect(() => applyEducationRothAtomically(uncommitted, later.selection, f.context)).toThrow(/original owned plan/);
      expect(canonicalSerialize(uncommitted)).toBe(stale);
      const tx = applyEducationRothAtomically(state, later.selection, f.context);
      expect(state.accounts[source]!.cash).toEqual(money("500.04"));
      expect(state.accounts[roth]!.cash).toEqual(money("499.98"));
      expect(state.accounts[siblingRoth]!.cash).toEqual(money("11.22"));
      expect(state.d2PostedTransactions?.[tx.id]?.registration).toMatchObject({ kind: "education_529_roth",
        education: { basisRecovered: money("40.00"), gross: money("49.95") } });
      expect(state.contributions?.[later.selection.binding.event.operationId]?.buckets[0]).toMatchObject({
        identity: `person:${child}:ira_shared:2026`, usedBefore: money("350.01"), amount: money("49.95"),
      });
      expect(() => observeAuthoritativeSourceHistory(state, f.context)).not.toThrow();
    } finally { rothBooks.delete(f.context.runId); }
  });

  it.each([
    { name: "exact remaining room", gross: "100.02", annualMaximum: "500.07", compensationMaximum: "450.03" },
    { name: "one cent over compensation room", gross: "100.03", annualMaximum: "500.07", compensationMaximum: "450.03",
      failure: expect.objectContaining({ issues: [expect.objectContaining({ code: "IRA_REGULAR_CAPACITY_INSUFFICIENT" })] }) },
    { name: "one cent over annual room", gross: "100.03", annualMaximum: "450.03", compensationMaximum: "500.07",
      failure: expect.objectContaining({ issues: [expect.objectContaining({ code: "IRA_REGULAR_CAPACITY_INSUFFICIENT" })] }) },
    { name: "omitted canonical 529 use", gross: "100.02", annualMaximum: "500.07", compensationMaximum: "450.03",
      omitHistory: true, failure: /canonical person-year IRA use/ },
  ])("reconciles a posted 529 transfer before regular BANK funding with $name", ({ gross, annualMaximum, compensationMaximum, omitHistory, failure }) => {
    const { document, f, selection } = trusteeTransfer(1, false);
    const { context } = f, { identity, event } = selection.binding;
    const childBank = domainId("account", uuid(370)), traditional = domainId("account", uuid(371));
    const opening = createAuthoritativeState({ ...f.state, accounts: { ...f.state.accounts,
      [childBank]: { id: childBank, ownerId: child, kind: "checking", cash: money("150.03") },
      [traditional]: { id: traditional, ownerId: child, kind: "retirement", cash: money("0") },
    } });
    rothBooks.set(context.runId, document.ports);
    try {
      applyEducationRothAtomically(opening, selection, context);
      const committed = canonicalSerialize(opening);
      const { contribution } = publishRegularIra(context, {
        householdId: identity.householdId, personId: child, bank: childBank, destinationAccountId: traditional,
        effectiveAt: "2026-01-20", sourceCashBefore: "150.03", destinationCashBefore: "0",
        gross, annualMaximum, compensationMaximum, usage: omitHistory ? [] : [{
          operationId: event.operationId, accountId: roth, effectiveAt: event.effectiveAt,
          character: "education_529_roth_transfer", amount: money("350.01"),
        }],
      });
      if (failure !== undefined) {
        expect(() => applyIraConversionAtomically(opening, contribution, context)).toThrow(failure);
        expect(canonicalSerialize(opening)).toBe(committed);
        return;
      }
      applyIraConversionAtomically(opening, contribution, context);
      expect(opening.accounts[childBank]!.cash).toEqual(money("50.01"));
      expect(opening.accounts[traditional]!.cash).toEqual(money("100.02"));
      expect(opening.accounts[roth]!.cash).toEqual(money("450.03"));
      expect(opening.contributions?.[contribution.operationId]?.buckets).toMatchObject([
        { identity: `person:${child}:ira_shared:2026`, amount: money("100.02"), remainingBefore: money("100.02") },
        { identity: `person:${child}:ira_compensation:2026`, amount: money("100.02"), remainingBefore: money("100.02") },
      ]);
      expect(() => observeAuthoritativeSourceHistory(opening, context)).not.toThrow();
    } finally {
      rothBooks.delete(context.runId);
      regularIraBankBooks.delete(context.runId);
      regularIraBooks.delete(context.runId);
    }
  });

  it("reconciles a trustee transfer before a later cash distribution from the same plan", () => {
    const transfer = trusteeTransfer(), { f } = transfer;
    const cash = cashAfterRoth(transfer), changed = cashAfterRoth(transfer, true);
    rothBooks.set(f.context.runId, transfer.document.ports);
    cashBooks.set(f.context.runId, cash.document.ports);
    try {
      const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createEducationRothParticipant(transfer.selection),
        createEducationCashParticipant(cash.selection)] });
      const actual = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
      const frozen = reference({ compiled: kernel.executable, runContext: f.context });
      expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
      expect(actual.state).toEqual(frozen.state);
      expect(actual.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
      expect(actual.periods[0]!.transactions.map(tx => tx.type)).toEqual(["education_529_roth_trustee_transfer", "education_529_cash_distribution"]);
      expect(actual.state.accounts[source]!.cash).toEqual(money("448.96"));
      expect(actual.state.accounts[bank]!.cash).toEqual(money("151.04"));
      expect(actual.state.accounts[roth]!.cash).toEqual(money("450.03"));
      expect(actual.state.d2PostedTransactions?.[actual.periods[0]!.transactions[1]!.id]?.registration).toMatchObject({
        kind: "education_529_cash", education: { planBasisBefore: money("520.05"), basisRecovered: money("80.83"), federalTaxableEarnings: money("20.20") },
      });
      expect(canonicalSerialize(createAuthoritativeState(actual.state))).toBe(canonicalSerialize(actual.state));
      const summary = runHouseholdKernel({ kernel, runContext: f.context });
      expect(summary.state).toEqual(actual.state);
      expect(() => createPortableHouseholdReplayArtifact(summary)).toThrow(/independent authored model is required/);
      const prefix = createAuthoritativeState(f.state);
      const opening = canonicalSerialize(prefix);
      expect(() => applyEducationCashAtomically(prefix, cash.selection, f.context)).toThrow(/plan cash frontier/);
      expect(canonicalSerialize(prefix)).toBe(opening);
      applyEducationRothAtomically(prefix, transfer.selection, f.context);
      const before = canonicalSerialize(prefix);
      for (const change of [{ beneficiaryId: sibling }, { planId: "renamed-529-plan" }, { providerId: "replacement-529-provider" }]) {
        const relabeled = cashAfterRoth(transfer, false, change);
        cashBooks.set(f.context.runId, relabeled.document.ports);
        expect(qualifyEducationCash(relabeled.selection, f.context).posting.gross).toEqual(money("101.03"));
        expect(() => applyEducationCashAtomically(prefix, relabeled.selection, f.context)).toThrow(/authenticated continuity/);
        expect(canonicalSerialize(prefix)).toBe(before);
      }
      cashBooks.set(f.context.runId, cash.document.ports);
      const staleDate = civilDate("2026-01-15");
      expect(() => applyEducationCashAtomically(prefix, { ...cash.selection,
        event: { ...cash.selection.event, effectiveAt: staleDate, cutoff: staleDate } }, f.context)).toThrow(/ORIGINAL_SCOPE_MISMATCH/);
      expect(canonicalSerialize(prefix)).toBe(before);
      const posted = createAuthoritativeState(actual.state), committed = canonicalSerialize(posted);
      expect(() => applyEducationCashAtomically(posted, cash.selection, f.context)).toThrow(/plan cash frontier/);
      expect(canonicalSerialize(posted)).toBe(committed);
      cashBooks.set(f.context.runId, changed.document.ports);
      expect(() => applyEducationCashAtomically(prefix, changed.selection, f.context)).toThrow(/committed trustee Roth transfer/);
      expect(canonicalSerialize(prefix)).toBe(before);
      cashBooks.set(f.context.runId, { ...cash.document.ports, trustee: () => ({ ...cash.document.originals.trustee, status: "withdrawn" }) });
      expect(() => applyEducationCashAtomically(prefix, cash.selection, f.context)).toThrow(/ORIGINAL_UNAVAILABLE/);
      expect(canonicalSerialize(prefix)).toBe(before);
    } finally { cashBooks.delete(f.context.runId); rothBooks.delete(f.context.runId); }
  });

  it("releases both 529 movements from a freshly registered worker and detects withdrawal after projection", () => {
    const { model, request, transfer, cash } = educationCashAfterRothModel();
    const { f } = transfer;
    const directory = mkdtempSync(join(tmpdir(), "pfm-529-replay-"));
    rothBooks.set(f.context.runId, transfer.document.ports);
    cashBooks.set(f.context.runId, cash.document.ports);
    try {
      const baseline: ForecastWorkerRequest = { operation: "baseline_forecast", requestId: 3, model, request,
        fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: {
          runId: request.runIdentity, dataClassification: "synthetic", executionLocation: "browser_worker", cacheState: "miss", modelCounts: {},
        },
      };
      const result = executeForecastWorkerRequest(baseline, { now: () => 0 });
      if (result.outcome !== "result" || !("scope" in result.result) || result.result.status === "unavailable") throw new Error(JSON.stringify(result));
      expect(result.result.points).toHaveLength(1);
      const point = result.result.points[0]!, basis = householdEvidenceProof(result.result.points)!;
      expect(point.netWorth.amount).toBe("1150.08");
      expect(basis.encoded).not.toContain("RAW_ORIGINAL_MARKER");
      const transported = structuredClone(basis);
      expect(() => restoreHouseholdForecastEvidence(transported)).toThrow(/portable checkpoint evidence is invalid or unavailable/);
      const restored = restoreHouseholdForecastEvidence(transported, model);
      const differentModel = { ...model, objects: { ...model.objects, Investment: [] } };
      expect(() => restoreHouseholdForecastEvidence(transported, differentModel)).toThrow(/portable checkpoint evidence is invalid or unavailable/);
      const frozen = reference({ compiled: restored.replay.kernel.executable, runContext: restored.replay.runContext });
      for (let attempt = 0; attempt < 2; attempt++) {
        const replay = replayHouseholdForecastWindow(restoreHouseholdForecastEvidence(transported, model), f.period);
        expect(replay.state).toEqual(frozen.state);
        expect(replay.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
        expect(replay.state.accounts[source]!.cash).toEqual(money("448.96"));
        expect(replay.state.accounts[bank]!.cash).toEqual(money("151.04"));
        expect(replay.state.accounts[roth]!.cash).toEqual(money("450.03"));
      }
      const fingerprint = point.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
      const evidence: EvidenceWorkerRequest = { operation: "monthly_evidence", requestId: 1, fingerprint, startIndex: 0, liabilityId: "",
        points: [point], source: { basis, model,
          ...(result.result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: result.result.diagnosticCatalogs }),
        },
      };
      const file = join(directory, "payload.json");
      writeFileSync(file, JSON.stringify({ family: "education_cash_after_roth", months: 1, revokeOnProjectedRequestId: 2,
        requests: [evidence, baseline, { ...evidence, requestId: 2 }] }));
      const processResult = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("../retirementCash/portableWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, PFM_RETIREMENT_CASH_TEST_PAYLOAD: file, PFM_ORDINARY_RETIREMENT_WORKER: "present" } });
      expect(processResult.error).toBeUndefined();
      expect(processResult.status, processResult.stderr).toBe(0);
      const replies: (EvidenceWorkerResponse | ForecastWorkerResponse)[] = JSON.parse(processResult.stdout);
      const milestones = replies.flatMap(reply => reply.requestId === 1 && reply.outcome === "progress" &&
        ["received", "source_bound", "restored", "projected"].includes(reply.phase) ? [reply.phase] : []);
      expect(milestones).toEqual(["received", "source_bound", "restored", "projected"]);
      expect(replies.filter(reply => reply.outcome !== "progress")).toMatchObject([
        { requestId: 1, outcome: "result", sourceIdentityMatched: true, detail: { income: "0", educationMovements: [
          { kind: "roth_trustee_transfer", gross: "350.01", basisRecovered: "280" },
          { kind: "nonqualified_distribution", gross: "101.03", basisRecovered: "80.83", federalTaxableEarnings: "20.2" },
        ] } },
        { requestId: 3, outcome: "result", result: { requiresRetirementCashSourceObservation: true } },
        { requestId: 2, outcome: "error", sourceIdentityMatched: false },
      ]);
      expect(replies.at(-2)).toMatchObject({ requestId: 2, outcome: "progress", phase: "projected", sourceIdentityMatched: true });
      cashBooks.delete(f.context.runId);
      expect(() => restoreHouseholdForecastEvidence(transported, model)).toThrow(/portable checkpoint evidence is invalid or unavailable/);
      expect(() => restoreHouseholdForecastEvidence({ ...transported }, model)).toThrow(/portable checkpoint evidence is invalid or unavailable/);
    } finally {
      cashBooks.delete(f.context.runId);
      rothBooks.delete(f.context.runId);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 40_000);

  it("reconciles a cash distribution before a later trustee transfer, down to the prior basis cent", () => {
    const transfer = trusteeTransfer(1, false), { f } = transfer;
    const correct = cashBeforeRoth(transfer), changed = cashBeforeRoth(transfer, true);
    cashBooks.set(f.context.runId, correct.cashPorts);
    rothBooks.set(f.context.runId, correct.rothPorts);
    try {
      const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createEducationRothParticipant(correct.rothSelection),
        createEducationCashParticipant(correct.cashSelection)] });
      const actual = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
      const frozen = reference({ compiled: kernel.executable, runContext: f.context });
      expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
      expect(actual.state).toEqual(frozen.state);
      expect(actual.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
      expect(actual.periods[0]!.transactions.map(tx => tx.type)).toEqual(["education_529_cash_distribution", "education_529_roth_trustee_transfer"]);
      expect(actual.state.accounts[source]!.cash).toEqual(money("448.96"));
      expect(actual.state.accounts[bank]!.cash).toEqual(money("151.04"));
      expect(actual.state.accounts[roth]!.cash).toEqual(money("450.03"));
      const prefix = createAuthoritativeState(f.state);
      const cash = applyEducationCashAtomically(prefix, correct.cashSelection, f.context);
      expect(prefix.d2PostedTransactions?.[cash.id]?.registration).toMatchObject({ kind: "education_529_cash", education: {
        gross: money("101.03"), basisRecovered: money("80.83"), federalTaxableEarnings: money("20.20"),
      } });
      const committed = canonicalSerialize(prefix);
      rothBooks.set(f.context.runId, changed.rothPorts);
      expect(() => applyEducationRothAtomically(prefix, changed.rothSelection, f.context)).toThrow(/committed distribution/);
      expect(canonicalSerialize(prefix)).toBe(committed);
    } finally { cashBooks.delete(f.context.runId); rothBooks.delete(f.context.runId); }
  });

  it("keeps original 529 books outside the 1, 12 and 24 month forecast and replay payloads", () => {
    const sizes = [1, 12, 24].map(months => {
      const { model, request, transfer, cash } = educationCashAfterRothModel(months);
      const { runId } = transfer.f.context;
      let planReads = 0, returnedPlanBytes = 0;
      const count = <T>(original: T): T => {
        planReads++;
        returnedPlanBytes += Buffer.byteLength(canonicalSerialize(original));
        return original;
      };
      rothBooks.set(runId, { ...transfer.document.ports, plan: (pin, cutoff) => count(transfer.document.ports.plan!(pin, cutoff)) });
      cashBooks.set(runId, { ...cash.document.ports, plan: (pin, cutoff) => count(cash.document.ports.plan!(pin, cutoff)) });
      try {
        const response = executeForecastWorkerRequest({ operation: "baseline_forecast", requestId: months, model, request,
          fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: {
            runId: request.runIdentity, dataClassification: "synthetic", executionLocation: "browser_worker", cacheState: "miss", modelCounts: {},
          } }, { now: () => 0 });
        if (response.outcome !== "result" || !("scope" in response.result) || response.result.status === "unavailable")
          throw new Error(JSON.stringify(response));
        const { points } = response.result;
        expect(points).toHaveLength(months);
        expect(points.at(-1)!.netWorth.amount).toBe("1150.08");
        const basis = householdEvidenceProof(points)!;
        const workerPayload = serialize(response);
        expect(basis.encoded).not.toContain("RAW_ORIGINAL_MARKER");
        expect(workerPayload.includes(Buffer.from("RAW_ORIGINAL_MARKER"))).toBe(false);
        expect(planReads).toBeGreaterThan(0);
        expect(returnedPlanBytes).toBeGreaterThan(0);
        return { planReads, returnedPlanBytes, replayBytes: Buffer.byteLength(basis.encoded), workerBytes: workerPayload.byteLength };
      } finally { cashBooks.delete(runId); rothBooks.delete(runId); }
    });
    // Source-book payload is measured separately from structured-clone-equivalent
    // transport, which preserves the single shared replay basis across points.
    for (const metric of ["planReads", "returnedPlanBytes", "replayBytes", "workerBytes"] as const) {
      const first = sizes[0]![metric], next = sizes[1]![metric], last = sizes[2]![metric];
      expect(last).toBeLessThanOrEqual(first + 3 * Math.max(first, next - first));
    }
  });
});
