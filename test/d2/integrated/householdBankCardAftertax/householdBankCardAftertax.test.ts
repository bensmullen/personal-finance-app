import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { applyD2SettlementAtomically, applyNativeHouseholdOriginalAtomically, cloneAuthoritativeState, createAuthoritativeState,
  applyPayrollHealthTransactionAtomically, payrollHealthPostingEvidence,
  d2SettlementPostingRegistration, requalifyD2SettlementReceiptHistory,
  visitOverlappingPayrollHealthPostings } from "../../../../src/state/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { domainId } from "../../../../src/identity/index.js";
import { compileHouseholdKernel, exportHouseholdReplayCheckpointRoots, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import type { HouseholdOperationFacts } from "../../../../src/simulation/r3/domainOperations.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { qualifyCardBankSource } from "../../../../src/simulation/d2/integration/cardBank/index.js";
import type { HouseholdBankOriginal } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { attachAftertaxPremiums, qualifyPremiumGuardPayrollRows } from "../../../../src/simulation/d2/integration/aftertaxPremiums/index.js";
import { fixture as legacyCardFixture } from "../cardBank/scenario.js";
import { confirmation, context, control, fixture, ids, install, opening, payable, payrollAccount, payrollOriginal,
  request, reset, source, sourceId } from "./scenario.js";

install();
beforeEach(reset);
const run = (options: Parameters<typeof fixture>[0] = {}) => {
  const f = fixture(options);
  for (const admitted of f.admissions) expect(admitted.diagnostics, JSON.stringify(admitted.diagnostics)).toEqual([]);
  const result = runHouseholdKernel({ kernel: f.kernel, runContext: f.context, resultTier: "detail" });
  expect(result.reachedThrough, JSON.stringify(result.diagnostics)).toBe(f.context.simulationEnd);
  return result;
};
const receipt = () => {
  const q = qualifyCardBankSource(sourceId, context());
  if (q.status !== "qualified") throw new Error(q.reason);
  return q.receipt;
};
describe("#280 authentic issuer and elected aftertax premium household BANK debits", () => {
  it.each([{ card: true, premium: false }, { card: false, premium: true }, { card: true, premium: true }])("executes independent and combined routes %j", options => {
    const r = run(options);
    expect(r.status, JSON.stringify(r.diagnostics)).toBe(options.card ? "incomplete" : "completed");
    if (options.card) expect(r.diagnostics).toContainEqual(expect.objectContaining({ code: "CARD_BANK_S7_INCOMPLETE" }));
    const paid = money(options.card ? "200" : "0").plus(money(options.premium ? "300.37" : "0"));
    const expense = money(options.card ? "20" : "0").plus(money(options.premium ? "300.37" : "0"));
    expect(r.state.accounts[ids.bank]!.cash.equals(money("1000").minus(paid))).toBe(true);
    expect(r.periods.reduce((m, p) => m.plus(p.statements.expenses), money("0")).equals(expense)).toBe(true);
    expect(r.periods.every(p => p.statements.income.isZero())).toBe(true);
    const proofs = Object.values(r.state.d2PostedTransactions ?? {});
    expect(proofs).toHaveLength((options.card ? 2 : 0) + (options.premium ? 1 : 0));
    if (options.premium) {
      expect(proofs.find(p => p.registration.kind === "household_domain")!.registration.personId).toBe(ids.other);
      expect(r.state.liabilities[payable]!.balance.isZero()).toBe(true);
    }
    if (options.card) {
      const q = Object.values(r.state.d2SettlementReceipts!)[0]!;
      expect(q.schemaVersion).toBe("d2-shared/settlement-receipt/v2");
      expect(q.nativeHousehold!.original.cashRole).toBe("nonbank");
      expect(q.originalTransaction.legs.some(l => l.type === "cash")).toBe(false);
      expect(q.nativeHousehold!.settlement.context.personId).toBe(ids.person);
      expect(q.kind).toBe("card_interest_payment");
      if (q.kind !== "card_interest_payment") throw new Error("Expected issuer card receipt");
      expect(q.interestAllocation.equals(money("20"))).toBe(true);
      expect(q.principalAllocation.equals(money("180"))).toBe(true);
      expect(q.feeAllocation.isZero()).toBe(true);
      expect(r.state.liabilities[ids.card]!.balance.equals(money("820"))).toBe(true);
    }
  });
  it("matches summary and detail without turning the subsidy into household cash or pretax payroll", () => {
    const f = fixture(), detail = runHouseholdKernel({ kernel: f.kernel, runContext: f.context, resultTier: "detail" }),
      summary = runHouseholdKernel({ kernel: f.kernel, runContext: f.context });
    expect(detail.status).toBe("incomplete");
    expect(detail.diagnostics).toContainEqual(expect.objectContaining({ code: "CARD_BANK_S7_INCOMPLETE" }));
    expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(detail.state));
    expect(Object.values(detail.state.d2PostedTransactions!).some(p => p.registration.kind === "payroll_health_deduction")).toBe(false);
    expect(detail.periods.flatMap(p => p.transactions).map(t => t.type)).toEqual([
      "issuer_card_charge", "funded_card_payment", "expense_recognition", "expense_settlement",
    ]);
    expect(canonicalSerialize(f.state)).toBe(canonicalSerialize(opening()));
  });
  it("preserves full unfunded recognition and the issuer charge without debiting cash", () => {
    const r = run({ cash: "10" });
    expect(r.status).toBe("incomplete");
    expect(r.state.accounts[ids.bank]!.cash.equals(money("10"))).toBe(true);
    expect(r.state.liabilities[ids.card]!.balance.equals(money("1020"))).toBe(true);
    expect(r.state.liabilities[payable]!.balance.equals(money("300.37"))).toBe(true);
    const unpaid = Object.values(r.state.obligations).filter(o => o.balanceEntityId === payable);
    expect(unpaid).toHaveLength(1);
    expect(unpaid[0]!.originalAmount.equals(money("300.37"))).toBe(true);
    expect(unpaid[0]!.outstandingAmount.equals(money("300.37"))).toBe(true);
    expect(r.periods.reduce((sum, p) => sum.plus(p.statements.expenses), money("0")).equals(money("320.37"))).toBe(true);
    expect(r.state.identities.settlementIds).toEqual([]);
    expect(Object.values(r.state.d2PostedTransactions!)).toHaveLength(1);
  });
  it.each(["owner", "member", "account", "permission", "revoked", "future"])("rejects BANK %s for both routes", mode => {
    control.bank = d => ({ ...d, originals: d.originals.map<HouseholdBankOriginal>(o => mode === "owner" && o.kind === "account"
      ? { ...o, owner: { kind: "person", id: ids.person } } : mode === "member" && o.kind === "membership"
        ? { ...o, personId: ids.household } : mode === "account" && o.kind === "account" ? { ...o, bankAccountId: ids.card }
          : mode === "permission" && o.kind === "permission" ? { ...o, direction: "credit" }
            : mode === "revoked" && o.kind === "permission" ? { ...o, status: "revoked" }
              : mode === "future" ? { ...o, publishedAt: instant("2029-01-01T00:00:00.000Z"), knownAt: instant("2029-01-01T00:00:00.000Z") } : o) });
    const f = fixture();
    expect(f.admissions[0]!.admittedOperationIds).toEqual([]);
    expect(qualifyCardBankSource(sourceId, context()).status).toBe("incomplete");
    expect(canonicalSerialize(f.state)).toBe(canonicalSerialize(opening()));
  });
  it.each(["missing", "quote", "late", "payer", "plan"])("rejects changed or unavailable elected premium %s", mode => {
    control.premium = d => mode === "missing" ? undefined : mode === "late" ? { ...d, knownAt: instant("2026-04-01T00:00:00.000Z") }
      : mode === "payer" ? { ...d, confirmation: { ...d.confirmation, proposal: { ...d.confirmation.proposal, payerId: ids.person } } }
        : { ...d, request: { ...d.request, coverages: d.request.coverages.map(c => mode === "plan" ? { ...c, planId: "changed-plan" }
          : { ...c, quote: { ...c.quote, member: money("301") } }) } };
    const f = fixture({ card: false });
    expect(f.admissions[0]!.admittedOperationIds).toEqual([]);
    expect(f.admissions[0]!.kernel.executable.reconciledOpeningState).toEqual(f.state);
  });
  it("rejects a source race after premium admission with no committed recognition or debit", () => {
    const f = fixture({ card: false });
    expect(f.admissions[0]!.diagnostics).toEqual([]);
    control.premium = () => undefined;
    const r = runHouseholdKernel({ kernel: f.kernel, runContext: f.context });
    expect(r.status).toBe("incomplete");
    expect(canonicalSerialize(r.state)).toBe(canonicalSerialize(f.state));
  });
  it("rejects duplicate payroll premium evidence for the same plan/member/month", () => {
    const f = fixture({ card: false }), guard = f.kernel.executable.participants![0]!;
    expect(f.admissions[0]!.diagnostics, JSON.stringify(f.admissions[0]!.diagnostics)).toEqual([]);
    const original = payrollOriginal(), state = opening();
    state.accounts[payrollAccount] = { id: payrollAccount, ownerId: ids.other, kind: "checking", cash: money("0") };
    applyPayrollHealthTransactionAtomically(state, original.transaction, original.deduction, f.context);
    const healthDeduction = payrollHealthPostingEvidence(state, original.transaction.id, f.context);
    expect(canonicalSerialize(healthDeduction)).toBe(canonicalSerialize(original.deduction));
    expect(Object.values(state.d2PostedTransactions!)).toHaveLength(1);
    const before = canonicalSerialize(state);
    const facts = { cash: { payrollWithholding: [{ healthDeduction }] } } as unknown as HouseholdOperationFacts;
    const descriptor = { id: "payroll", domain: "cash_flow", sequencingInstant: instant("2026-02-10T00:00:00.000Z"),
      dependsOn: [], resourceAccesses: [], traceRefs: [] };
    expect(() => guard.observe!(descriptor, facts, {})).toThrow("DUPLICATE_PREMIUM_PAYROLL_ROUTE");
    const summaryFacts = { summary: { cash: { payrollWithholding: [{ healthDeduction }] } } } as unknown as HouseholdOperationFacts;
    expect(() => guard.observe!(descriptor, summaryFacts, {})).toThrow("DUPLICATE_PREMIUM_PAYROLL_ROUTE");
    const kernel = compileHouseholdKernel({ ...f.kernel.executable, reconciledOpeningState: state }, f.context.simulationStart);
    const rejected = runHouseholdKernel({ kernel, runContext: f.context });
    expect(rejected.status).toBe("incomplete");
    expect(rejected.diagnostics).toContainEqual(expect.objectContaining({ message: "DUPLICATE_PREMIUM_PAYROLL_ROUTE" }));
    expect(canonicalSerialize(rejected.state)).toBe(before);
    expect(canonicalSerialize(state)).toBe(before);
    expect(canonicalSerialize(f.state)).toBe(canonicalSerialize(opening()));
  });
  it("finds long legacy periods after cold validation and keeps discarded candidate intervals private", () => {
    const run = context(), original = payrollOriginal();
    const start = instant("2026-02-01T00:00:00.000Z"), end = instant("2031-01-01T00:00:00.000Z");
    control.payroll = { ...original, deduction: { ...original.deduction,
      source: { ...original.deduction.source, periodStart: start, periodEnd: end } } };
    const state = opening();
    state.accounts[payrollAccount] = { id: payrollAccount, ownerId: ids.other, kind: "checking", cash: money("0") };
    const candidate = cloneAuthoritativeState(state);
    applyPayrollHealthTransactionAtomically(candidate, original.transaction, control.payroll.deduction, run);
    const cold = createAuthoritativeState({ ...candidate, d2PostedTransactions: { ...candidate.d2PostedTransactions } });
    const scope = { householdId: ids.household, planId: "health-plan", coverageId: "different-coverage",
      payerId: ids.person, memberIds: [ids.other], start: instant("2030-12-01T00:00:00.000Z"), end };
    const matches = (opening: typeof state, premium = scope) => {
      const found: string[] = [];
      visitOverlappingPayrollHealthPostings(opening, run, premium, deduction => found.push(deduction.transactionId), () => {});
      return found;
    };
    expect(matches(state)).toEqual([]);
    expect(matches(candidate)).toEqual([original.transaction.id]);
    expect(matches(cold)).toEqual([original.transaction.id]);
    expect(matches(cold, { ...scope, householdId: domainId("household", "28000000-0000-4000-8000-000000000099") })).toEqual([]);
    expect(matches(cold, { ...scope, start: end, end: instant("2031-02-01T00:00:00.000Z") })).toEqual([]);
    expect(matches(cold, { ...scope, start: instant("2026-01-01T00:00:00.000Z"), end: start })).toEqual([]);
    expect(matches(cold, { ...scope, memberIds: [] })).toEqual([]);
    expect(matches(cold, { ...scope, memberIds: [], payerId: ids.other })).toEqual([original.transaction.id]);
    const f = fixture({ card: false });
    expect(f.admissions[0]!.admittedOperationIds).toHaveLength(1);
    const denied = runHouseholdKernel({ kernel: f.kernel, runContext: run, overlay: { reconciledOpeningState: cold } });
    expect(denied.status).toBe("incomplete");
    expect(denied.diagnostics).toContainEqual(expect.objectContaining({ message: "DUPLICATE_PREMIUM_PAYROLL_ROUTE" }));
    expect(canonicalSerialize(denied.state)).toBe(canonicalSerialize(cold));
    const replaced = cloneAuthoritativeState(candidate);
    replaced.d2PostedTransactions = {};
    expect(() => matches(replaced)).toThrow("Posting proof history changed");
    control.payroll = { ...control.payroll, deduction: { ...control.payroll.deduction, employeeAmount: money("299") } };
    expect(() => matches(cold)).toThrow();
  });
  it("rejects missing and mismatched elected rows before using their period as a dispatch key", () => {
    const c = context(), original = payrollOriginal(), d = original.deduction, state = opening();
    state.accounts[payrollAccount] = { id: payrollAccount, ownerId: ids.other, kind: "checking", cash: money("0") };
    applyPayrollHealthTransactionAtomically(state, original.transaction, d, c);
    const row = { transactionId: original.transaction.id, at: d.at, incomeId: d.source.incomeId, ownerId: d.source.ownerId,
      employerId: d.source.employerId, occurrenceId: d.source.occurrenceId, depositAccountId: d.source.bankAccountId, healthDeduction: d };
    const facts = (withholding = row) => ({ cash: { payrollWithholding: [withholding] } } as unknown as HouseholdOperationFacts);
    const observation = { postingProofs: state.d2PostedTransactions, context: c };
    expect(qualifyPremiumGuardPayrollRows(facts(), observation, () => {})).toEqual([{ source: d.source, members: undefined }]);
    expect(() => qualifyPremiumGuardPayrollRows(facts({ ...row, transactionId: "" as typeof row.transactionId }), observation, () => {}))
      .toThrow("PAYROLL_POSTING_UNAVAILABLE");
    expect(() => qualifyPremiumGuardPayrollRows(facts(), { ...observation, postingProofs: {} }, () => {}))
      .toThrow("PAYROLL_POSTING_UNAVAILABLE");
    expect(() => qualifyPremiumGuardPayrollRows(facts({ ...row, employerId: "other-employer" }), observation, () => {}))
      .toThrow("PAYROLL_HEALTH_ORIGINAL_UNAVAILABLE");
  });
  it.each(["late", "issuer", "missing"])("rejects unavailable or changed card originals: %s", mode => {
    control.card = d => mode === "missing" ? undefined : mode === "late" ? { ...d, provenance: d.provenance.map(p => ({ ...p,
      knownAt: instant("2026-04-01T00:00:00.000Z") })) } : { ...d, payment: { ...d.payment, issuerId: "different-issuer" } };
    const f = fixture({ premium: false }), r = runHouseholdKernel({ kernel: f.kernel, runContext: f.context });
    expect(r.state.accounts[ids.bank]!.cash.equals(money("1000"))).toBe(true);
    expect(r.state.identities.postedTransactionIds).toHaveLength(0);
  });
  it("rejects an actual BANK owner mismatch before either writer can commit", () => {
    const r = receipt(), state = opening();
    state.accounts[ids.bank] = { ...state.accounts[ids.bank]!, ownerId: ids.person };
    const before = canonicalSerialize(state);
    expect(() => applyNativeHouseholdOriginalAtomically(state, r.originalTransaction, d2SettlementPostingRegistration(r, "original"), context())).toThrow();
    expect(canonicalSerialize(state)).toBe(before);
  });
  it("rejects a changed issuer and repeated transaction atomically, then treats exact paid replay as idempotent", () => {
    const r = receipt(), state = opening();
    applyNativeHouseholdOriginalAtomically(state, r.originalTransaction, { ...d2SettlementPostingRegistration(r, "original"), operationId: r.originalTransaction.id }, context());
    const before = canonicalSerialize(state);
    control.card = d => ({ ...d, version: "amended" });
    expect(() => applyD2SettlementAtomically(state, r, context())).toThrow();
    expect(canonicalSerialize(state)).toBe(before);
    reset();
    expect(applyD2SettlementAtomically(state, r, context()).status).toBe("committed");
    const paid = canonicalSerialize(state);
    expect(applyD2SettlementAtomically(state, r, context()).status).toBe("already_committed");
    expect(canonicalSerialize(state)).toBe(paid);
    expect(() => applyNativeHouseholdOriginalAtomically(state, r.originalTransaction, d2SettlementPostingRegistration(r, "original"), context())).toThrow();
    expect(canonicalSerialize(state)).toBe(paid);
  });
  it("rejects an unbound household premium and preserves legacy Person receipt bytes", () => {
    const f = fixture({ card: false, premium: false }), c = context();
    const rejected = attachAftertaxPremiums({ kernel: f.kernel, request: request(), asOf: civilDate("2026-03-02"),
      confirmed: [confirmation()], representations: [] });
    expect(rejected.admittedOperationIds).toEqual([]);
    control.legacy = true;
    const legacy = receipt();
    expect(legacy.schemaVersion).toBe("d2-shared/settlement-receipt/v1");
    expect("nativeHousehold" in legacy).toBe(false);
    const old = legacyCardFixture(), result = runHouseholdKernel({ kernel: old.kernel, runContext: old.context });
    expect(result.status).toBe("incomplete");
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "CARD_BANK_S7_INCOMPLETE" }));
    expect(result.state.d2SettlementReceipts![legacy.id]).toEqual(legacy);
    expect(c.asOf).toBe(old.context.asOf);
  });
  it("retains legacy premium journal bytes and exact reattachment without another expense", () => {
    const base = fixture({ card: false, premium: false }), state = opening();
    state.accounts[ids.bank] = { ...state.accounts[ids.bank]!, ownerId: ids.other };
    const kernel = compileHouseholdKernel({ ...base.kernel.executable, reconciledOpeningState: state }, base.context.simulationStart);
    const legacy = attachAftertaxPremiums({ kernel, request: request(), asOf: civilDate("2026-03-02"), confirmed: [confirmation()], representations: [] });
    expect(legacy.diagnostics).toEqual([]);
    const legacyResult = runHouseholdKernel({ kernel: legacy.kernel, runContext: base.context, resultTier: "detail" }), modern = run({ card: false });
    expect(legacyResult.status).toBe("completed");
    expect(legacyResult.periods.flatMap(p => p.transactions)).toEqual(modern.periods.flatMap(p => p.transactions));
    expect(Object.values(legacyResult.state.d2PostedTransactions ?? {})).toHaveLength(0);
    const f = fixture({ card: false });
    const again = attachAftertaxPremiums({ kernel: f.kernel, request: request(), asOf: civilDate("2026-03-02"), runContext: f.context,
      confirmed: [{ ...confirmation(), householdExpenseSource: source() }], representations: [] });
    expect(again.diagnostics).toEqual([]);
    expect(again.kernel).toBe(f.kernel);
  });
  it.each([false, true])("reauthenticates committed cold portable replay (card=%s)", card => {
    // The first retained checkpoint is at month 12. Both routes must have
    // genuine posted proof there, before the selected month is replayed.
    const f = fixture({ card, premium: !card, months: 13, cash: card ? "1000" : "10000" });
    for (const admitted of f.admissions) expect(admitted.diagnostics, JSON.stringify(admitted.diagnostics)).toEqual([]);
    const r = runHouseholdKernel({ kernel: f.kernel, runContext: f.context, resultTier: "detail" }),
      summary = runHouseholdKernel({ kernel: f.kernel, runContext: f.context }),
      artifact = createPortableHouseholdReplayArtifact(summary);
    const checkpoints = exportHouseholdReplayCheckpointRoots(summary);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.at).toBe(r.periods.at(-1)!.period.start);
    const committed = Object.values(checkpoints[0]!.state.d2PostedTransactions ?? {});
    expect(committed.filter(p => p.registration.kind === (card ? "card_interest_payment" : "household_domain")))
      .toHaveLength(card ? 2 : 11);
    if (!card) expect(committed[0]!.registration).toMatchObject({ personId: ids.other });
    expect(r.state.accounts[ids.bank]!.cash.equals(money(card ? "800" : "6395.56"))).toBe(true);
    expect(() => restorePortableHouseholdReplayArtifact(artifact)).not.toThrow();
    const dir = mkdtempSync(join(tmpdir(), "pfm-stage-e-")), path = join(dir, "payload.json");
    try {
      for (const mode of ["valid", "missing", "changed", "revoked"] as const) {
        writeFileSync(path, JSON.stringify({ artifact, selected: r.periods.at(-1)!.period, mode, card }));
        const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
          fileURLToPath(new URL("./portableWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 15_000,
          env: { ...process.env, PFM_STAGE_E_PAYLOAD: path } });
        expect(child.status, child.stderr).toBe(0);
        expect(JSON.parse(child.stdout)).toEqual(mode === "valid" ? { state: canonicalSerialize(r.state) } : { rejected: true });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
    if (card) control.card = () => undefined;
    else control.premium = () => undefined;
    expect(() => createAuthoritativeState(r.state)).toThrow();
    expect(() => requalifyD2SettlementReceiptHistory(r.state, context())).toThrow();
  }, 30_000);
  it("keeps 1/12/24 actual premium proofs compact and linear without copying original catalogs", () => {
    const sizes = [];
    for (const count of [1, 12, 24]) {
      reset();
      const r = run({ card: false, months: count + 1, cash: "10000" });
      expect(r.status, JSON.stringify(r.diagnostics)).toBe("completed");
      expect(Object.values(r.state.d2PostedTransactions!)).toHaveLength(count);
      const encoded = JSON.stringify(r.state.d2PostedTransactions);
      expect(encoded).not.toContain("coverages");
      expect(encoded).not.toContain("amountBasis");
      expect(encoded).not.toContain("effectiveUntil");
      expect(encoded).not.toContain("household-expense-original/v1");
      sizes.push(encoded.length);
    }
    expect(sizes[1]!).toBeLessThan(sizes[0]! * 13);
    expect(sizes[2]!).toBeLessThan(sizes[1]! * 2.1);
  });
});
