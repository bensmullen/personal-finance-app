import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import type { EvidenceWorkerRequest, ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";
import { domainId } from "../../../../src/identity/index.js";
import { applyWorkplaceCashAtomically, createAuthoritativeState, observeAuthoritativeSourceHistory, taxBalanceIds } from "../../../../src/state/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, Quantity, SHARE } from "../../../../src/values/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { createWorkplaceCashParticipant, qualifyWorkplaceCash } from "../../../../src/simulation/d2/integration/retirementLifecycle/workplaceCash.js";
import type { WorkplaceCashSelection } from "../../../../src/simulation/d2/integration/retirementLifecycle/workplaceSelection.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { five, scenario } from "../../retirement/plans/originalBinding/fixtures.js";
import { fixture, ids, uuid } from "../retirementCash/scenario.js";
import { employerWage, type EmployerWageSourceMode } from "../../../fixtures/employerWage.js";
import { accountId, addSecondEmployerDeposit, books, publishedEmployer, workplaceModel } from "./workplaceFixture.js";

describe("Workplace original employer cash and annual capacity", () => {
  it.each(five.map(route => route.family))("commits exact %s employer cash without using household funding", family => {
    const { source, f, selection } = publishedEmployer(family);
    books.set(f.context.runId, source.providers);
    try {
      const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createWorkplaceCashParticipant(selection)] });
      const actual = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
      const frozen = reference({ compiled: kernel.executable, runContext: f.context });
      expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
      expect(actual.state).toEqual(frozen.state);
      expect(actual.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
      expect(actual.state.accounts[accountId]!.cash).toEqual(money("151.28"));
      expect(actual.state.accounts[ids.bank]!.cash).toEqual(money("19.82"));
      expect(actual.state.contributions?.[selection.operationId]).toMatchObject({ amount: money("1.01"), character: "workplace_original_employer_pretax" });
      const buckets = actual.state.contributions?.[selection.operationId]?.buckets ?? [];
      expect(buckets.length).toBeGreaterThan(1);
      for (const bucket of buckets) expect(bucket).toMatchObject({ amount: money("1.01"), usedBefore: money("0"), annualLimit: money("1000") });
      expect(canonicalSerialize(createAuthoritativeState(actual.state))).toBe(canonicalSerialize(actual.state));
      books.delete(f.context.runId);
      expect(() => observeAuthoritativeSourceHistory(actual.state, f.context)).toThrow(/originals/);
    } finally { books.delete(f.context.runId); }
  });

  it("rejects an unconfirmed deposit and preserves capacity after one cent of destination drift", () => {
    const unsigned = publishedEmployer("403b", false);
    books.set(unsigned.f.context.runId, unsigned.source.providers);
    try {
      const held = createAuthoritativeState(unsigned.f.state), before = canonicalSerialize(held);
      expect(() => applyWorkplaceCashAtomically(held, unsigned.selection, unsigned.f.context)).toThrow(/signed settled cash/);
      expect(canonicalSerialize(held)).toBe(before);
      const signed = publishedEmployer("403b");
      books.set(signed.f.context.runId, signed.source.providers);
      held.accounts[accountId]!.cash = money("150.28");
      const stale = canonicalSerialize(held);
      expect(() => applyWorkplaceCashAtomically(held, signed.selection, signed.f.context)).toThrow(/exact owned destination/);
      expect(canonicalSerialize(held)).toBe(stale);
    } finally { books.delete(unsigned.f.context.runId); }
  });

  it("requires the complete signed history of a previously posted workplace addition", () => {
    const first = publishedEmployer("403b", true, 1, true), { source, f, selection } = first;
    const { firstFunding, nextAt, prior, publishHistory, selectNext } = addSecondEmployerDeposit(first);
    books.set(f.context.runId, source.providers);
    try {
      const state = createAuthoritativeState(f.state);
      applyWorkplaceCashAtomically(state, selection, f.context);
      const prefix = canonicalSerialize(state);
      for (const row of [undefined, { ...prior, effectiveAt: civilDate("2026-02-14") }, { ...prior, family: "federal_tsp" as const },
        { ...prior, sponsorId: "previous-employer" }, { ...prior, claimId: "different-claim" },
        { ...prior, fundingPublisherId: "wrong-issuer" },
        { ...prior, sourceReferenceId: "different-funding-item" }, { ...prior, amount: money("1.02") }]) {
        publishHistory(row);
        const nextSelection = selectNext();
        expect(qualifyWorkplaceCash(nextSelection, f.context).posting.amount).toEqual(money("2.03"));
        expect(() => applyWorkplaceCashAtomically(state, nextSelection, f.context)).toThrow(/complete matching original and canonical annual scope usage/);
        expect(canonicalSerialize(state)).toBe(prefix);
      }
      publishHistory(prior);
      const fundingBook = source.sourceChanges.get("funding")!;
      source.sourceChanges.set("funding", (book, read) => book.query.operationId === selection.operationId ? { ...book,
        revisions: [{ originalId: firstFunding.originalId, revisionId: "first-funding-withdrawal", knownAt: nextAt,
          effective: firstFunding.effective, kind: "withdrawal" }],
      } : fundingBook(book, read));
      expect(() => applyWorkplaceCashAtomically(state, selectNext(), f.context)).toThrow(/KNOWN_REVISION/);
      expect(canonicalSerialize(state)).toBe(prefix);
      source.sourceChanges.set("funding", fundingBook);
      applyWorkplaceCashAtomically(state, selectNext(), f.context);
      expect(state.accounts[accountId]!.cash).toEqual(money("153.31"));
      expect(state.accounts[ids.bank]!.cash).toEqual(money("19.82"));
      const usage = state.contributions?.[selectNext().operationId];
      expect(usage?.buckets).toHaveLength(prior.capacityKeys.length);
      for (const scope of usage?.buckets ?? []) expect(scope).toMatchObject({ amount: money("2.03"), usedBefore: money("1.01") });
      expect(canonicalSerialize(createAuthoritativeState(state))).toBe(canonicalSerialize(state));
      expect(() => observeAuthoritativeSourceHistory(state, f.context)).not.toThrow();
      const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createWorkplaceCashParticipant([selectNext(), selection])] });
      const optimized = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
      const frozen = reference({ compiled: kernel.executable, runContext: f.context });
      expect(optimized.periods, JSON.stringify(optimized.diagnostics)).toHaveLength(1);
      expect(optimized.periods[0]!.transactions.map(tx => tx.id)).toEqual([selection.operationId, selectNext().operationId]);
      expect(optimized.periods[0]!.transactions).toEqual(frozen.periods[0]!.transactions);
      expect(optimized.state).toEqual(state);
      expect(optimized.state).toEqual(frozen.state);
    } finally { books.delete(f.context.runId); }
  });

  it.each(["withdrawal", "amendment"] as const)("rejects a year-book %s newly known at the release cutoff", kind => {
    const { source, f, selection } = publishedEmployer("403b");
    const knownAt = civilDate("2026-03-01");
    const later = { asOf: instant("2026-03-02T00:00:00.000Z"), dataCutoff: instant("2026-03-02T00:00:00.000Z") };
    let withdrawn = false;
    source.sourceChanges.set("funding", book => !withdrawn || book.query.dataCutoff < knownAt ? book : ({ ...book,
      revisions: [{ originalId: book.originals[0]!.originalId, revisionId: "funding-withdrawal", knownAt,
        effective: book.originals[0]!.effective, kind }],
    }));
    books.set(f.context.runId, source.providers);
    try {
      const state = createAuthoritativeState(f.state);
      applyWorkplaceCashAtomically(state, selection, f.context);
      const prefix = canonicalSerialize(state);
      expect(() => observeAuthoritativeSourceHistory(state, later)).not.toThrow();
      withdrawn = true;
      expect(() => observeAuthoritativeSourceHistory(state, f.context)).not.toThrow();
      expect(() => observeAuthoritativeSourceHistory(state, later)).toThrow(/KNOWN_REVISION/);
      expect(canonicalSerialize(state)).toBe(prefix);
    } finally { books.delete(f.context.runId); }
  });

  it("does not choose a same-date winner when originals require the same workplace cash and annual room", () => {
    const first = publishedEmployer("403b", true, 1, true), { f, selection, source } = first;
    const { selectNext } = addSecondEmployerDeposit(first, selection.effectiveAt);
    books.set(f.context.runId, source.providers);
    try {
      const kernel = applyHouseholdExecutionOverlay(f.kernel, { participants: [createWorkplaceCashParticipant([selection, selectNext()])] });
      const results = [runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" }),
        reference({ compiled: kernel.executable, runContext: f.context })];
      for (const result of results) {
        expect(result.periods).toEqual([]);
        expect(result.diagnostics.map(diagnostic => diagnostic.code)).toContain("HOUSEHOLD_CONTENTION_UNRESOLVED");
        expect(result.state).toEqual(f.state);
      }
    } finally { books.delete(f.context.runId); }
  });

  it.each([false, true])("keeps 1, 12 and 24 month workplace replay and worker evidence compact (second deposit %s)", schedule => {
    const sizes = [1, 12, 24].map(months => {
      const { f, source, model, request } = workplaceModel(months, schedule);
      let publisherBytes = 0;
      books.set(f.context.runId, source.providers.map(provider => ({ ...provider, readOriginals: query => {
        const book = provider.readOriginals(query);
        if (book !== undefined) publisherBytes += Buffer.byteLength(canonicalSerialize(book));
        return book;
      } })));
      try {
        const { response } = workplaceForecast(model, request, months);
        const { points } = response.result;
        expect(points).toHaveLength(months);
        expect(money(points.at(-1)!.netWorth.amount)).toEqual(money(schedule ? "173.13" : "171.10"));
        const basis = householdEvidenceProof(points)!;
        for (const marker of ["authorizations", "confirmed_zero"]) expect(basis.encoded).not.toContain(marker);
        expect(source.readCounts).toEqual(source.authCounts);
        return { replayBytes: Buffer.byteLength(basis.encoded), workerBytes: serialize(response).byteLength,
          planReads: source.readCounts.plan, publisherBytes };
      } finally { books.delete(f.context.runId); }
    });
    for (const metric of ["replayBytes", "workerBytes", "planReads", "publisherBytes"] as const) {
      const first = sizes[0]![metric], next = sizes[1]![metric], last = sizes[2]![metric];
      expect(first).toBeGreaterThan(0);
      expect(last).toBeLessThanOrEqual(first + 3 * Math.max(first, next - first));
    }
  });

  it.each([false, true])("requires host registration and rechecks release in a fresh workplace worker (second deposit %s)", schedule => {
    const { f, source, model, request } = workplaceModel(1, schedule);
    const directory = mkdtempSync(join(tmpdir(), "pfm-workplace-replay-"));
    books.set(f.context.runId, source.providers);
    try {
      const { baseline, response } = workplaceForecast(model, request, 3);
      const { points, diagnosticCatalogs } = response.result;
      expect(money(points[0]!.netWorth.amount)).toEqual(money(schedule ? "173.13" : "171.10"));
      const point = points[0]!, basis = householdEvidenceProof(points)!;
      const evidence: EvidenceWorkerRequest = { operation: "monthly_evidence", requestId: 1,
        fingerprint: point.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId, startIndex: 0, liabilityId: "", points: [point],
        source: { model, basis, ...(diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs }) } };
      const path = join(directory, "payload.json");
      for (const mode of ["present", "absent"]) {
        writeFileSync(path, JSON.stringify({ family: schedule ? "workplace_schedule" : "workplace_cash", months: 1, revokeOnProjectedRequestId: 2,
          requests: mode === "present" ? [evidence, baseline, { ...evidence, requestId: 2 }] : [evidence, baseline] }));
        const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
          fileURLToPath(new URL("../retirementCash/portableWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, PFM_RETIREMENT_CASH_TEST_PAYLOAD: path, PFM_ORDINARY_RETIREMENT_WORKER: mode } });
        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
        const replies = JSON.parse(child.stdout);
        if (mode === "present") {
          expect(replies).toContainEqual(expect.objectContaining({ requestId: 2, outcome: "progress", phase: "projected" }));
          expect(replies.filter((event: { outcome: string }) => event.outcome !== "progress")).toMatchObject([
            { requestId: 1, outcome: "result", detail: { workplaceDeposits: [{ amount: "1.01", family: "federal_tsp", payer: "employer" },
              ...(schedule ? [{ amount: "2.03", family: "federal_tsp", payer: "employer" }] : []),
            ] } },
            { requestId: 3, outcome: "result", result: { requiresRetirementCashSourceObservation: true } },
            { requestId: 2, outcome: "error", sourceIdentityMatched: false },
          ]);
        } else expect(replies).toMatchObject([{ outcome: "error" }, { outcome: "result", result: { status: "unavailable",
          diagnostics: [expect.objectContaining({ code: "WORKPLACE_CASH_ORIGINAL_INCOMPLETE" })] } }]);
      }
    } finally {
      books.delete(f.context.runId);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 40_000);

  it.each([false, true])("commits the signed 403(b) paycheck and federal credit with after-tax election %s", afterTax => {
    const family = "403b", source = scenario([{ family, payer: "employee", person: ids.person }]);
    const account = domainId("account", uuid(302)), position = domainId("position", uuid(303)), priorAccount = domainId("account", uuid(304));
    const incomeId = domainId("income", uuid(305));
    const state = createAuthoritativeState({ accounts: {
      [account]: { id: account, ownerId: ids.person, kind: "retirement", cash: money("150.27") },
      [priorAccount]: { id: priorAccount, ownerId: ids.person, kind: "retirement", cash: money("17.25") },
      [ids.bank]: { id: ids.bank, ownerId: ids.person, kind: "checking", cash: money("19.82") },
    }, positions: { [position]: { id: position, accountId: account, quantity: Quantity.parse("0", SHARE), carryingValue: money("0"), price: money("100") } },
    contributions: { [`prior-401k:${ids.person}`]: { id: `prior-401k:${ids.person}`, at: instant("2026-01-15T00:00:00.000Z"),
      personId: ids.person, accountId: priorAccount, character: "traditional_401k", amount: money("17.25"), source: "opening",
      buckets: [{ identity: `person:${ids.person}:401k_elective:2026`, amount: money("17.25"), annualLimit: money("1000"), ruleIds: ["synthetic-401k"] }] } },
    });
    const f = fixture(1, state, "2026-02"), employerId = "sponsor-0", firstPayday = "2026-02-15";
    const paycheck = employerWage(f.context, { householdId: ids.household, personId: ids.person, bankAccountId: ids.bank,
      bankOwner: "person", employerId, incomeId, firstPayday, gross: "500.05", employeeDeductions: [{ positionId: position, amount: "1.01" }],
      withholding: { id: "synthetic-federal-remittance", version: "payroll-withholding/v1", incomeId, ownerId: ids.person, employerId,
        depositAccountId: ids.bank, jurisdiction: "US:FEDERAL", start: instant(`${firstPayday}T00:00:00.000Z`),
        provenance: "synthetic employer archive", userConfirmed: true, calculation: { kind: "fixed", amount: money("19.81") } },
    });
    const wage = paycheck.income.householdWageSource!;
    const bucket = afterTax ? { taxBucket: "non_roth_after_tax", contributionType: "employee_after_tax" } as const
      : { taxBucket: "pretax", contributionType: "ordinary_deferral" } as const;
    source.edit("plan", o => ({ ...o, householdId: ids.household, payload: { members: o.payload.members.map(m => ({ ...m, destinationAccountId: account,
      permissions: m.permissions.map(p => ({ ...p, ...bucket })),
    })) } }));
    source.edit("funding", o => ({ ...o, householdId: ids.household, payload: { authorizations: o.payload.authorizations.map(a => ({ ...a,
      ...bucket, destinationAccountId: account, employeePayrollSettlement: { wageSourceId: wage.original.sourceId, wageRevisionId: wage.original.revisionId,
        bankCashBefore: money("19.82"), destinationCashBefore: money("150.27"), positionId: position, withholding: money("19.81") },
    })) } }));
    source.edit("legal", o => ({ ...o, householdId: ids.household, payload: { ...o.payload,
      permissions: o.payload.permissions.map(p => ({ ...p, destinationAccountId: account, permission: { ...p.permission, ...bucket },
        capacities: afterTax ? p.capacities.filter(scope => scope.limitScope.kind !== "aggregate_deferral") : p.capacities,
      })) } }));
    source.edit("history", o => ({ ...o, householdId: ids.household }));
    const [funding] = source.originals.filter(o => o.role === "funding"), event = funding!.payload.authorizations[0]!;
    const selection: WorkplaceCashSelection = { scenarioId: f.context.scenarioId, householdId: ids.household, personId: ids.person, destinationAccountId: account,
      family, effectiveAt: event.effectiveAt, operationId: event.operationId, pins: source.request().pins,
      payroll: { incomeId, bankAccountId: ids.bank, bank: wage.bank, original: wage.original } };
    books.set(f.context.runId, source.providers);
    try {
      const candidate = createAuthoritativeState(state);
      const tx = applyWorkplaceCashAtomically(candidate, selection, f.context);
      expect(tx.type).toBe("payroll_income");
      expect(candidate.accounts[ids.bank]!.cash).toEqual(money("499.05"));
      expect(candidate.accounts[account]!.cash).toEqual(money("150.27"));
      expect(candidate.positions[position]!.carryingValue).toEqual(money("1.01"));
      expect(candidate.positions[taxBalanceIds("US:FEDERAL", "2026").creditPositionId]!.carryingValue).toEqual(money("19.81"));
      const usage = candidate.contributions?.[event.operationId];
      const elective = usage?.buckets.find(scope => scope.identity === `person:${ids.person}:401k_elective:2026`);
      if (afterTax) {
        expect(usage).toMatchObject({ character: "workplace_original_employee_non_roth_after_tax", amount: money("1.01") });
        expect(elective).toBeUndefined();
        expect(usage?.buckets.find(scope => scope.identity === `person:${ids.person}:401k_additions:${employerId}:2026`))
          .toMatchObject({ amount: money("1.01"), usedBefore: money("0"), remainingBefore: money("1000") });
      } else expect(elective).toMatchObject({ amount: money("1.01"), usedBefore: money("17.25"), remainingBefore: money("982.75") });
      expect(canonicalSerialize(createAuthoritativeState(candidate))).toBe(canonicalSerialize(candidate));
      if (!afterTax) {
        const prior = state.contributions![`prior-401k:${ids.person}`]!;
        const zero = createAuthoritativeState({ ...state, contributions: { ...state.contributions,
          "zero-election": { ...prior, id: "zero-election", amount: money("0"),
            buckets: prior.buckets.map(scope => ({ ...scope, amount: money("0") })) },
        } });
        applyWorkplaceCashAtomically(zero, selection, f.context);
        expect(zero.contributions?.[event.operationId]?.buckets.find(scope => scope.identity === `person:${ids.person}:401k_elective:2026`))
          .toMatchObject({ amount: money("1.01"), usedBefore: money("17.25"), remainingBefore: money("982.75") });
        const { source: _opening, ...journalEntry } = prior;
        const wrongDate = createAuthoritativeState({ ...state, contributions: { [prior.id]: { ...journalEntry, at: instant("2026-01-16T00:00:00.000Z") } } });
        const before = canonicalSerialize(wrongDate);
        expect(() => applyWorkplaceCashAtomically(wrongDate, selection, f.context)).toThrow(/complete matching original and canonical annual scope usage/);
        expect(canonicalSerialize(wrongDate)).toBe(before);
      }
      const invalidModes: readonly EmployerWageSourceMode[] = ["missing", "withdrawn", "changed", "duplicate", "late", "bank_owner", "bank_other_person", "bank_permission"];
      for (const mode of invalidModes) {
        paycheck.source.mode = mode;
        expect(() => observeAuthoritativeSourceHistory(candidate, f.context), mode).toThrow();
        const failed = createAuthoritativeState(state), before = canonicalSerialize(failed);
        expect(() => applyWorkplaceCashAtomically(failed, selection, f.context), mode).toThrow();
        expect(canonicalSerialize(failed), mode).toBe(before);
      }
      paycheck.source.mode = "available";
      let historyReads = 0;
      books.set(f.context.runId, source.providers.map(port => port.role !== "history" ? port : { ...port,
        readOriginals: query => ++historyReads > 2 ? undefined : port.readOriginals(query),
      }));
      const revokedDuringCommit = createAuthoritativeState(state), prefix = canonicalSerialize(revokedDuringCommit);
      expect(() => applyWorkplaceCashAtomically(revokedDuringCommit, selection, f.context)).toThrow(/independently authenticated/);
      expect(historyReads).toBeGreaterThan(2);
      expect(canonicalSerialize(revokedDuringCommit)).toBe(prefix);
    } finally { books.delete(f.context.runId); }
  });
});

function workplaceForecast(model: ForecastWorkerRequest["model"], request: ReturnType<typeof workplaceModel>["request"], requestId: number) {
  const baseline: ForecastWorkerRequest = { operation: "baseline_forecast", requestId, model, request,
    fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: {
      runId: request.runIdentity, dataClassification: "synthetic", executionLocation: "browser_worker", cacheState: "miss", modelCounts: {},
    } };
  const response = executeForecastWorkerRequest(baseline, { now: () => 0 });
  if (response.outcome !== "result" || !("scope" in response.result) || response.result.status === "unavailable")
    throw new Error(JSON.stringify(response));
  return { baseline, response: { ...response, result: response.result } };
}
