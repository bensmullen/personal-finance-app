import { describe, expect, it } from "vitest";
import { applyD2HelocOriginalAtomically, applyD2SettlementAtomically, cloneAuthoritativeState, consumerHelocChargeLiabilityId, createAuthoritativeState,
  requalifyD2SettlementReceiptHistory, d2PostedTransactionArchiveDelta } from "../../../../src/state/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { deriveStatements } from "../../../../src/statements/index.js";
import { money, USD } from "../../../../src/values/index.js";
import { admitted, authorityStatus, context, ids, opening, sources, original, reconstruct } from "./scenario.js";
import { instant } from "../../../../src/time/index.js";
import { createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { compileHouseholdKernel, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { createConsumerHelocDrawParticipant } from "../../../../src/simulation/d2/integration/b1Shared/helocDraw.js";
import { registerConsumerDebtPublisher } from "../../../../src/simulation/d2/integration/b1Shared/originals.js";
import type { ConsumerHelocObligationOriginal, ConsumerHelocPaymentOriginal, ConsumerHelocServiceOriginal }
  from "../../../../src/simulation/d2/integration/b1Shared/helocService.js";
import type { ConsumerDebtSourceBinding } from "../../../../src/simulation/d2/integration/b1Shared/references.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";

describe("P1 canonical HELOC original/settlement archive", () => {
  it.each([
    ["fully funded", "500", true, "394.90", "900", "0"],
    ["cash one cent short", "105.09", true, "105.09", "1000", "5.10"],
    ["no authority", "500", false, "500", "1000", "5.10"],
    ["separate wholly funded payment", "500", true, "394.90", "900", "0"],
    ["separate payment missing", "500", false, "500", "1000", "5.10"],
  ] as const)("recognizes independently before selected installment service (%s)", (mode, cash, authorized, remainingCash, remainingPrincipal, remainingCharges) => {
    const raw = original(`independent:${mode}`);
    const payable = consumerHelocChargeLiabilityId(ids.principal);
    const run = { ...context, runId: runId("149b0000-0000-4000-8000-000000000006"), scenarioId: scenarioId("149b0000-0000-4000-8000-000000000007"),
      simulationStart: instant("2026-02-01T00:00:00.000Z"), simulationEnd: instant("2026-03-01T00:00:00.000Z") };
    const opening = createAuthoritativeState({ accounts: { [ids.bank]: { id: ids.bank, ownerId: ids.person, kind: "checking", cash: money(cash) } },
      liabilities: { [ids.principal]: { id: ids.principal, balance: money("1000") }, [payable]: { id: payable, balance: money("0") } } });
    const binding: ConsumerDebtSourceBinding = { version: "b1-debt-source/v1", family: "heloc", liabilityId: ids.principal, householdId: ids.household,
      personId: ids.person, legalOwnerId: ids.person, bankAccountId: ids.bank, scenarioId: run.scenarioId, issuerId: "synthetic-issuer",
      issuerAccountId: raw.request.line.lineId, issuer: { publisherId: `phase-issuer:${mode}`, locator: "phase", revisionId: "1" },
      bank: { publisherId: `phase-bank:${mode}`, locator: "permission", revisionId: "1" } };
    const effectiveAt = instant("2026-02-01T14:00:00.000Z");
    const { payment, ...request } = raw.request;
    const service: ConsumerHelocServiceOriginal | ConsumerHelocObligationOriginal = mode.startsWith("separate")
      ? { version: "b1-heloc-obligation-document/v1", request, issuerId: "synthetic-issuer", effectiveAt, feeNature: "none" }
      : { version: "b1-heloc-service-document/v1", request: raw.request, issuerId: "synthetic-issuer", effectiveAt, feeNature: "none" };
    const debit: ConsumerHelocPaymentOriginal = { version: "b1-heloc-payment-document/v1", issuerId: "synthetic-issuer", effectiveAt, payment };
    const revision = { status: "active" as const, revisionId: "1", effectiveFrom: run.simulationStart, effectiveUntil: run.simulationEnd,
      knownAt: run.dataCutoff, publishedAt: run.dataCutoff };
    let paymentAvailable = mode === "separate wholly funded payment";
    registerConsumerDebtPublisher({ kind: "issuer", publisherId: binding.issuer.publisherId, read: query => {
      const original = query.issuerPurpose === "heloc_service" ? service :
        query.issuerPurpose === "heloc_payment" && paymentAvailable ? debit : undefined;
      return original === undefined ? undefined : { version: "b1-debt-original-inventory/v1", query, kind: "issuer",
        checkedAt: run.asOf, completeThrough: run.dataCutoff, completeness: "complete", revisions: [{ ...revision, original }] };
    } });
    if (authorized) registerConsumerDebtPublisher({ kind: "bank", publisherId: binding.bank.publisherId, read: query => ({
      version: "b1-debt-original-inventory/v1", query, kind: "bank", checkedAt: run.asOf, completeThrough: run.dataCutoff,
      completeness: "complete", revisions: [{ ...revision, original: { accountId: ids.bank, accountOwnerId: ids.person, accountKind: "checking",
        householdId: ids.household, personId: ids.person, authorization: { authorizationId: "named-phase-bank-debit",
          eventId: raw.request.payment.operationId, eventAt: effectiveAt, direction: "debit", amount: money("105.10") } } }],
    }) });
    const kernel = compileHouseholdKernel({ reconciledOpeningState: opening, reconciledPrimitiveState: createPrimitiveRuntimeStateStore(),
      scenarioIdentity: run.scenarioId, executionMonths: 1, scenarioBindings: {},
      participants: [createConsumerHelocDrawParticipant({ bindings: [binding], run })] }, run.simulationStart);
    const runContext = createRunContext({ ...run, baseCurrency: USD });
    const output = runHouseholdKernel({ kernel, runContext, resultTier: "detail" });
    expect(output.periods).toHaveLength(1);
    expect(output.periods[0]!.statements.expenses.equals(money("5.10"))).toBe(true);
    expect(output.state.accounts[ids.bank]!.cash.equals(money(remainingCash))).toBe(true);
    expect(output.state.liabilities[ids.principal]!.balance.equals(money(remainingPrincipal))).toBe(true);
    expect(output.state.liabilities[payable]!.balance.equals(money(remainingCharges))).toBe(true);
    expect(Object.values(output.state.obligations)[0]!.outstandingAmount.equals(money(remainingCharges))).toBe(true);
    expect(output.state.identities.settlementIds).toHaveLength(remainingPrincipal === "900" ? 1 : 0);
    const reference = runReference({ compiled: kernel.executable, runContext });
    expect(reference.state).toEqual(output.state);
    expect(reference.periods.map(period => period.statements)).toEqual(output.periods.map(period => period.statements));
    if (paymentAvailable) {
      paymentAvailable = false;
      expect(() => createAuthoritativeState(output.state)).toThrow();
      const recognized = runHouseholdKernel({ kernel, runContext, resultTier: "detail" });
      expect(recognized.state.accounts[ids.bank]!.cash.equals(money("500"))).toBe(true);
      expect(recognized.state.liabilities[payable]!.balance.equals(money("5.10"))).toBe(true);
      expect(recognized.periods[0]!.transactions).toEqual(output.periods[0]!.transactions.filter(transaction => transaction.type === "heloc_interest"));
    }
  });

  it("rejects a purported complete issuer statement published before the covered period ended", () => {
    const raw = original("backdated"), t = raw.request.terms!, q = t.issuerQuote!;
    const request = { ...raw.request, terms: { ...t, issuerQuote: { ...q,
      source: { ...q.source, publishedAt: raw.request.line.source.publishedAt, asOf: raw.request.line.source.asOf } } } };
    expect(reconstruct("backdated", { ...raw, request })).toBeUndefined();
  });
  it("regenerates B1 computed interest rather than treating an issuer tag as proof", () => {
    const raw = original("computed"), r = raw.request;
    const { issuerQuote: _quote, ...terms } = r.terms!;
    const request = { ...r, terms: { ...terms, method: "b1_daily_simple" as const, allocation: null }, line: { ...r.line,
      rate: { source: r.line.source, indexId: "synthetic-index", spreadPpm: 20000n, lookbackDays: 2, resetIntervalDays: 365,
        priorResetAt: r.line.period.start, priorRatePpm: 60000n, nextResetOrdinal: 1, roundingIncrementPpm: 1000n, rounding: "half_up" as const,
        initialCapPpm: 20000n, recurringCapPpm: 10000n, lifetimeFloorPpm: 30000n, lifetimeCeilingPpm: 120000n,
        legalMaximum: null, resets: [], observations: [] } } };
    const source = { ...raw, request }; sources.set("computed", source);
    const receipt = reconstruct("computed", source)!;
    expect(receipt.interest.equals(money("5.10"))).toBe(true);
    expect(applyD2SettlementAtomically(opening(), receipt, context).status).toBe("committed");
  });
  it("settles a fully sourced final balloon fee as expense and never as principal", () => {
    const raw = original("balloon"), r = raw.request, t = r.terms!, q = t.issuerQuote!;
    const phase = { ...t.phase, kind: "balloon" as const, endExclusive: r.line.period.endExclusive }, total = money("1007.10");
    const source = { ...raw, bankOpening: money("2000"), feeNature: "documented_service_expense" as const,
      bankDebit: { ...raw.bankDebit, amount: total }, request: { ...r,
        line: { ...r.line, maturityAt: phase.endExclusive, phases: [r.line.phases[0]!, phase] },
        terms: { ...t, phase, total, closingPrincipal: money("0"), allocation: { ...t.allocation!, principal: money("1000") },
          issuerQuote: { ...q, principal: money("1000"), closingPrincipal: money("0"), fees: money("2"), total },
          finalQuote: { source: t.source, dueAt: t.dueAt, principal: money("1000"), interest: money("5.10"), fee: { amount: money("2"), source: t.source } } },
        payment: { ...r.payment, amount: total, funding: { ...r.payment.funding!, amount: total } } } };
    sources.set("balloon", source);
    const receipt = reconstruct("balloon", source)!, state = opening(); state.accounts[ids.bank]!.cash = money("2000");
    expect(applyD2SettlementAtomically(state, receipt, context).status).toBe("committed");
    expect(state.accounts[ids.bank]!.cash.equals(money("992.90"))).toBe(true);
    expect(state.liabilities[ids.principal]!.balance.isZero()).toBe(true);
    expect(receipt.originalTransaction.legs[0]!.amount.equals(money("7.10"))).toBe(true);
  });
  it("reduces principal separately from recognized interest and actual BANK gross", () => {
    const receipt = admitted(), state = opening();
    expect(applyD2SettlementAtomically(state, receipt, context).status).toBe("committed");
    expect(state.accounts[ids.bank]!.cash.equals(money("394.90"))).toBe(true);
    expect(state.liabilities[ids.principal]!.balance.equals(money("900"))).toBe(true);
    expect(state.liabilities[ids.charges]!.balance.isZero()).toBe(true);
    const statements = deriveStatements(state, [receipt.originalTransaction, receipt.paymentTransaction], USD);
    expect(statements.netWorth.equals(money("-505.10"))).toBe(true);
    const before = canonicalSerialize(state);
    expect(applyD2SettlementAtomically(state, receipt, context).status).toBe("already_committed");
    expect(canonicalSerialize(state)).toBe(before);
    requalifyD2SettlementReceiptHistory(createAuthoritativeState(state), context);
    const delta = d2PostedTransactionArchiveDelta(state, opening());
    expect(Object.keys(delta.set)).toHaveLength(2);
  });
  it("supports one authentic zero-charge principal journal without a phantom original expense", () => {
    const receipt = admitted("zero", "0"), state = opening();
    expect(receipt.originalTransaction).toBe(receipt.paymentTransaction);
    expect(applyD2SettlementAtomically(state, receipt, context).status).toBe("committed");
    expect(Object.keys(state.d2PostedTransactions!)).toHaveLength(1);
    expect(receipt.paymentTransaction.legs.some(l => l.type === "expense")).toBe(false);
    expect(state.accounts[ids.bank]!.cash.equals(money("400"))).toBe(true);
    expect(state.liabilities[ids.principal]!.balance.equals(money("900"))).toBe(true);
    requalifyD2SettlementReceiptHistory(createAuthoritativeState(state), context);
    expect(applyD2SettlementAtomically(state, receipt, context).status).toBe("already_committed");
  });
  it("pairs an earlier actually archived charge with exactly one later settlement", () => {
    const receipt = admitted("paired"), state = opening();
    expect(applyD2HelocOriginalAtomically(state, receipt, context).status).toBe("qualified");
    expect(state.liabilities[ids.principal]!.balance.equals(money("1000"))).toBe(true);
    expect(state.liabilities[ids.charges]!.balance.equals(money("5.10"))).toBe(true);
    expect(applyD2SettlementAtomically(state, receipt, context).status).toBe("committed");
    expect(state.liabilities[ids.charges]!.balance.isZero()).toBe(true);
  });
  it("re-evaluates the independent original B1 request and actual debit on cold restore", () => {
    const receipt = admitted("restore"), state = opening();
    applyD2SettlementAtomically(state, receipt, context);
    const original = sources.get("restore")!, t = original.request.terms!, q = t.issuerQuote!;
    sources.set("restore", { ...original, bankDebit: { ...original.bankDebit, authenticated: false },
      request: { ...original.request, payment: { ...original.request.payment, status: "settled" } } });
    expect(() => requalifyD2SettlementReceiptHistory(createAuthoritativeState(state), context)).toThrow("SOURCE_INCOMPLETE");
    sources.set("restore", original);
    sources.set("restore", { ...original, request: { ...original.request, terms: { ...t, issuerQuote: { ...q,
      source: { ...q.source, sourcePublication: "altered original publisher text" } } } } });
    expect(() => requalifyD2SettlementReceiptHistory(state, context)).toThrow("differs");
    sources.set("restore", original);
    sources.set("restore", { ...original, request: { ...original.request, terms: { ...t, issuerQuote: { ...q, interest: money("5.11") } } } });
    expect(() => requalifyD2SettlementReceiptHistory(state, context)).toThrow("SOURCE_INCOMPLETE");
    sources.set("restore", original);
    authorityStatus.available = false;
    try { expect(() => requalifyD2SettlementReceiptHistory(state, context)).toThrow("SOURCE_INCOMPLETE"); }
    finally { authorityStatus.available = true; }
    requalifyD2SettlementReceiptHistory(state, context);
    expect(state.accounts[ids.bank]!.cash.equals(money("394.90"))).toBe(true);
  });
  it("rejects stale balances, changed identity, unsigned fees and renamed approvals atomically", () => {
    const receipt = admitted("reject"), state = opening(), before = canonicalSerialize(state);
    expect(() => applyD2SettlementAtomically(state, { ...receipt, operationId: "renamed" }, context)).toThrow("differs");
    expect(() => applyD2SettlementAtomically(state, { ...receipt, feeNature: "unsupported" as typeof receipt.feeNature }, context)).toThrow();
    const stale = cloneAuthoritativeState(state); stale.liabilities[ids.principal]!.balance = money("999");
    expect(() => applyD2SettlementAtomically(stale, receipt, context)).toThrow("principal opening");
    const unfunded = cloneAuthoritativeState(state); unfunded.accounts[ids.bank]!.cash = money("1");
    expect(() => applyD2SettlementAtomically(unfunded, receipt, context)).toThrow("BANK opening");
    expect(canonicalSerialize(state)).toBe(before);
  });
  it("keeps 1/12/120 monthly proofs bounded and validates unchanged hot-path archives without source rescans", () => {
    const sizes = [1, 12, 120].map(n => canonicalSerialize(Array.from({ length: n }, (_, i) => {
      const raw = original(`monthly:${i}`, "5.10", i);
      return reconstruct(`monthly:${i}`, raw)!;
    })).length);
    expect(sizes[1]!).toBeLessThan(sizes[0]! * 13);
    expect(sizes[2]!).toBeLessThan(sizes[0]! * 130);
    const receipt = admitted("hot"), state = opening(); authorityStatus.calls = 0;
    applyD2SettlementAtomically(state, receipt, context);
    expect(authorityStatus.calls).toBe(2);
    let previous = state;
    for (let i = 0; i < 120; i++) {
      const clone = cloneAuthoritativeState(previous);
      expect(Object.keys(d2PostedTransactionArchiveDelta(clone, previous).set)).toHaveLength(0);
      previous = clone;
    }
    expect(authorityStatus.calls).toBe(2);
  });
});
