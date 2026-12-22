import { describe, expect, it } from "vitest";
import { accountingTransactionId, assertBalanced, createAccountingLeg, createAccountingTransaction } from "../../../../src/accounting/index.js";
import { stableContributionRuleId } from "../../../../src/application/compiler/contributionAuthoring.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../src/funding/index.js";
import type { PerformanceObserver } from "../../../../src/diagnostics/index.js";
import { domainId, generatedOccurrenceKey } from "../../../../src/identity/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../src/lineage/index.js";
import { contributionCharacters } from "../../../../src/rules/contribution2026.js";
import { applyD2SettlementAtomically, applyFsaRestrictedStateEventAtomically, applyRestrictedFsaMedicalOriginalAtomically, authoritativeCheckpointDelta,
  authoritativeFsaOpeningTransfer, authoritativeFsaRestrictedPlan, cloneAuthoritativeState,
  createAuthoritativeState, createIndexedExecutionState, materializeExecutionState, observeAuthoritativeSourceHistory,
  qualifyFsaRestrictedEvent, restoreAuthoritativeCheckpointDelta, snapshotAuthoritativeCheckpoint } from "../../../../src/state/index.js";
import { fsaScopeId, type FsaIdentity, type FsaPlan, type FsaReceipt, type FsaRequest } from "../../../../src/simulation/d2/health/fsa/index.js";
import { fsaPayrollDigest, type FsaOriginalContribution } from "../../../../src/simulation/d2/health/fsa/payrollBinding/index.js";
import { qualifyHouseholdPayrollHealth, registerHouseholdPayrollHealthProvider } from "../../../../src/simulation/d2/health/premiums/payrollBinding/index.js";
import { compactFsaCatalogDigest, compactFsaOriginalDigest, compactFsaPrefix, fsaPayrollExpenseId, fsaRestrictedOriginalDigest,
  registerCompactFsaRestrictedPublisher, registerFsaRestrictedOriginalPublisher,
  type CompactFsaOriginal, type CompactFsaPrefix, type CompactFsaRestrictedPublisher, type FsaRestrictedOriginal } from "../../../../src/simulation/d2/integration/healthShared/originals.js";
import type { FsaEventReference } from "../../../../src/simulation/d2/integration/healthShared/contracts.js";
import { registerFsaCashSourceProvider, type FsaCashSource } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { originalRegistration, originalTransaction, qualifyFsaCashOriginal, qualifyFsaCashSource } from "../../../../src/simulation/d2/integration/fsaCash/source.js";
import { registerFsaYearChainOriginalProvider, type FsaYearOriginal, type FsaYearOriginalRole,
  type FsaYearOriginalRoles } from "../../../../src/simulation/d2/health/fsa/yearChain/originalBinding/index.js";
import { registerHouseholdBankOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { householdWageOriginalDigest, registerHouseholdWageOriginalProvider,
  type HouseholdWageOriginal, type HouseholdWageSourceRef } from "../../../../src/simulation/d2/integration/householdWages/index.js";
import { compileHouseholdKernel, replayHouseholdForecastWindow, runHouseholdForecastSummary, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { payrollContributionCandidate, type PayrollContributionAllocation } from "../../../../src/simulation/payrollContributions.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { cashComparison, inspectMonthlyMoney } from "../../../../src/application/monthlyMoney.js";
import { createHouseholdTaxParticipant, taxBalanceIds } from "../../../../src/simulation/tax/participant.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, Quantity, Rate, rateConvention, Ratio, SHARE, USD, Unit } from "../../../../src/values/index.js";
import { employee, evidence, grant, window, request } from "../../health/fsa/payrollBinding/fixtures.js";
import { bank, coverage, household, payroll, person, scenario } from "../../health/premiums/payrollBinding/fixtures.js";
import { taxRule } from "../../../fixtures/t1aTaxRules.js";
import { provenance, source as medicalSource } from "../fsaCash/scenario.js";

import { id, start, payday, period, known, jurisdiction, employer, scope, scopeKey, gross, retirement, position, incomeId, expenseId, payable, recurrence, credit, transactionId, successorScope, successorYear, closeAt, medicalOriginals, medicalReadMeters, fixture } from "./payrollFixture.js";

describe("actual health FSA payroll", () => {
  const compactCases = [[1, "990"], [12, "880"], [24, "760"]] as const;
  // Retain only completed numeric measurements, never the live compact
  // publisher, medical meter, indexed state, or restored checkpoint.
  const compactSamples = new Map<number, Readonly<Record<string, number>>>();
  it.each([true, false])("posts the independently signed composed paycheck with person BANK=%s", ownBank => {
    const f = fixture(`439:route:${ownBank}`, ownBank);
    const actual = f.post();
    expect(actual.transactions).toHaveLength(1);
    assertBalanced(actual.transactions[0]!);
    expect(actual.state.accounts[bank]!.cash).toEqual(money("1350"));
    expect(actual.state.positions[position]!.carryingValue).toEqual(money("100"));
    expect(actual.state.positions[credit.creditPositionId]!.carryingValue).toEqual(money("150"));
    expect(actual.transactions[0]!.legs.filter(leg => leg.type === "expense").map(leg => leg.amount)).toEqual([money("300"), money("100")]);
    expect(f.qualifiedPremium?.payrollHealth.deduction.employerAmount).toEqual(money("700"));
    expect(authoritativeFsaRestrictedPlan(actual.state, scope)?.balance).toMatchObject({ employeeFunded: money("100"), currentRemaining: money("1000") });
    expect(authoritativeFsaRestrictedPlan(f.opening, scope)?.balance.employeeFunded).toEqual(money("0"));
    const initial = snapshotAuthoritativeCheckpoint(f.opening);
    const delta = authoritativeCheckpointDelta(actual.state, initial, (a, b) => canonicalSerialize(a) === canonicalSerialize(b));
    const restored = restoreAuthoritativeCheckpointDelta(initial, delta);
    expect(canonicalSerialize(restored)).toBe(canonicalSerialize(actual.state));
    // Exercise the decoded opening lane: proof values are equal, but the
    // record and its proof objects have no persistent index ancestry.
    const decodedOpening = { ...initial, fsaRestrictedEvents: Object.fromEntries(
      Object.entries(initial.fsaRestrictedEvents ?? {}).map(([key, proof]) => [key, { ...proof }])) };
    const before = canonicalSerialize(decodedOpening);
    const cold = restoreAuthoritativeCheckpointDelta(decodedOpening, delta);
    expect(canonicalSerialize(cold)).toBe(canonicalSerialize(actual.state));
    const openingKeys = Object.keys(decodedOpening.fsaRestrictedEvents);
    expect(openingKeys).toHaveLength(1);
    const openingKey = openingKeys[0]!;
    expect(Object.keys(delta.records.fsaRestrictedEvents!.set)).toHaveLength(1);
    expect(delta.records.fsaRestrictedEvents!.remove).toEqual([]);
    const change = delta.records.fsaRestrictedEvents!;
    for (const invalid of [
      { ...change, remove: [openingKey] },
      { ...change, set: { ...change.set, [openingKey]: { ...decodedOpening.fsaRestrictedEvents[openingKey]!, ordinal: 9 } } },
    ]) {
      expect(() => restoreAuthoritativeCheckpointDelta(decodedOpening, {
        ...delta, records: { ...delta.records, fsaRestrictedEvents: invalid },
      })).toThrow();
      expect(canonicalSerialize(decodedOpening)).toBe(before);
    }
    expect(authoritativeFsaRestrictedPlan(createAuthoritativeState(actual.state), scope)?.balance.employeeFunded).toEqual(money("100"));
  });

  it("uses separate signed income and payroll exclusions and actual paid credit in the tax participant", () => {
    const f = fixture("439:tax", false);
    const actual = f.forecast();
    expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
    expect(actual.state.accounts[bank]?.cash).toEqual(money("1350"));
    expect(actual.state.liabilities[credit.liabilityId]?.balance).toEqual(money("170"));
    expect(actual.state.positions[credit.creditPositionId]?.carryingValue).toEqual(money("0"));
    expect(actual.diagnostics.some(d => d.message.includes("health wage base") || d.message.includes("Explicit tax funding"))).toBe(false);
    const journals = f.detail().periods.flatMap(p => p.transactions);
    expect(journals.find(tx => tx.type === "tax_liability")?.legs).toMatchObject([
      { type: "tax", posting: "debit", amount: money("320") },
      { type: "liability", posting: "credit", amount: money("320"), entityId: credit.liabilityId },
    ]);
    expect(journals.find(tx => tx.type === "tax_credit_application")?.legs).toMatchObject([
      { type: "liability", posting: "debit", amount: money("150"), entityId: credit.liabilityId },
      { type: "asset", posting: "credit", amount: money("150"), entityId: credit.creditPositionId },
    ]);
  });

  it("reconciles the actual signed payroll journal in the selected monthly read model", () => {
    const f = fixture("439:monthly-payroll", true, { missingFunding: true });
    const forecast = f.forecast();
    const reference = f.reference();
    expect(reference.periods).toHaveLength(1);
    expect(canonicalSerialize(reference.state)).toBe(canonicalSerialize(forecast.state));
    const basis = createPortableHouseholdReplayArtifact(forecast);
    const transported = JSON.parse(JSON.stringify(basis));
    const cold = restorePortableHouseholdReplayArtifact(transported);
    const warm = restorePortableHouseholdReplayArtifact(transported);
    for (const restored of [cold, warm]) {
      const replay = replayHouseholdForecastWindow(restored, period);
      expect(replay.periods).toHaveLength(1);
      expect(replay.state.accounts[bank]?.cash).toEqual(money("1350"));
      expect(replay.state.fsaRestrictedEvents).toEqual(forecast.state.fsaRestrictedEvents);
      expect(replay.state.d2PostedTransactions).toEqual(forecast.state.d2PostedTransactions);
    }
    const traceId = calculationTraceId(`household:replay:${forecast.runMetadata.inputFingerprint}:${period.start}:${period.end}`);
    const detail = inspectMonthlyMoney({ periodStart: period.start, periodEnd: period.end,
      cash: { currency: "USD", amount: forecast.state.accounts[bank]!.cash.amount.toString() },
      traceRefs: [{ ...calculationTraceRef(traceId), replayArtifact: { basis, start: period.start, end: period.end } }] });
    expect(detail).toMatchObject({ income: "2000", payroll: "2000", employee: "100", deposited: "1350", cashChange: "1350",
      withholdingAmount: "150", totalUses: "650", unallocated: "1350", unreconciled: "1350", additionalFunding: "0",
      health: { payrollPremium: "300", payrollFsa: "100", medicalPaid: "0", medicalReimbursed: "0" } });
    expect(detail.categories).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "workplace", amount: "100" }),
      expect.objectContaining({ kind: "tax", amount: "150" }),
      expect.objectContaining({ label: "Employee health premiums deducted from pay", amount: "300" }),
      expect.objectContaining({ label: "Employee FSA funding deducted from pay", amount: "100" }),
    ]));
    expect(cashComparison(detail)).toMatchObject({ coherent: true, scale: "2000", overflow: false });
    const committed = canonicalSerialize(forecast.state);
    f.withdrawAfter(1);
    expect(() => restorePortableHouseholdReplayArtifact(transported)).toThrow();
    expect(() => restorePortableHouseholdReplayArtifact(JSON.parse(JSON.stringify(basis)))).toThrow();
    expect(() => replayHouseholdForecastWindow(warm, period)).toThrow();
    expect(canonicalSerialize(forecast.state)).toBe(committed);
  });

  it("keeps the signed BANK result when FSA law is missing", () => {
    const f = fixture("439:missing-law", true, { missingLaw: true });
    const actual = f.forecast();
    expect(actual.state.accounts[bank]?.cash).toEqual(money("1350"));
    expect(actual.diagnostics.some(d => d.message.includes("health wage base is missing"))).toBe(true);
  });

  it("retains factual withholding without recognizing tax when funding is missing", () => {
    const actual = fixture("439:missing-funding", true, { missingFunding: true }).forecast();
    expect(actual.state.accounts[bank]?.cash).toEqual(money("1350"));
    expect(actual.state.positions[credit.creditPositionId]?.carryingValue).toEqual(money("150"));
    expect(actual.state.liabilities[credit.liabilityId]).toBeUndefined();
    expect(actual.diagnostics.some(d => d.message.includes("Explicit tax funding"))).toBe(true);
  });

  it("refuses a one-cent mismatch in original post-contribution wage bases", () => {
    const actual = fixture("439:wrong-first-base", true, { incomeContributionExclusion: "99.99" }).forecast();
    expect(actual.state.accounts[bank]?.cash).toEqual(money("1350"));
    expect(actual.state.positions[credit.creditPositionId]?.carryingValue).toEqual(money("150"));
    expect(actual.diagnostics.some(d => d.message.includes("missing exact existing contribution treatment"))).toBe(true);
  });

  it("archives an explicit zero FSA occurrence without an extra expense or cash journal", () => {
    const f = fixture("439:zero", true, { zeroFsa: true });
    const actual = f.post();
    expect(actual.transactions).toHaveLength(1);
    expect(actual.transactions[0]!.legs.filter(leg => leg.type === "expense").map(leg => leg.amount)).toEqual([money("300")]);
    expect(actual.state.accounts[bank]!.cash).toEqual(money("1450"));
    expect(authoritativeFsaRestrictedPlan(actual.state, scope)?.effect).toMatchObject({ kind: "employee", amount: money("0") });
  });

  it.each([true, false])("uses independently signed FSA-only payroll with person BANK=%s", ownBank => {
    const f = fixture(`439:fsa-only:${ownBank}`, ownBank, { noPremium: true });
    const direct = f.post();
    expect(direct.transactions[0]?.legs.filter(leg => leg.type === "expense").map(leg => leg.amount)).toEqual([money("100")]);
    expect(direct.state.accounts[bank]!.cash).toEqual(money("1650"));
    for (const actual of [f.forecast(), f.reference()]) {
      expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
      expect(actual.state.accounts[bank]!.cash).toEqual(money("1650"));
      expect(actual.state.liabilities[credit.liabilityId]?.balance).toEqual(money("230"));
      expect(actual.state.positions[credit.creditPositionId]?.carryingValue).toEqual(money("0"));
    }
    const journals = f.detail().periods.flatMap(p => p.transactions);
    expect(journals.find(tx => tx.type === "tax_liability")?.legs).toMatchObject([
      { type: "tax", posting: "debit", amount: money("380") },
      { type: "liability", posting: "credit", amount: money("380") },
    ]);
    expect(journals.find(tx => tx.type === "tax_credit_application")?.legs).toMatchObject([
      { type: "liability", posting: "debit", amount: money("150") },
      { type: "asset", posting: "credit", amount: money("150") },
    ]);
  });

  it.each([true, false])("posts zero net and no-withholding FSA-only paychecks with person BANK=%s", ownBank => {
    const zero = fixture(`439:zero-net:${ownBank}`, ownBank, { noPremium: true, zeroNet: true }).post();
    expect(zero.state.accounts[bank]?.cash).toEqual(money("0"));
    expect(zero.transactions[0]?.legs.some(leg => leg.type === "cash")).toBe(false);
    expect(authoritativeFsaRestrictedPlan(zero.state, scope)?.balance.employeeFunded).toEqual(money("1750"));
    const noTax = fixture(`439:no-withholding:${ownBank}`, ownBank, { noPremium: true, noWithholding: true }).post();
    expect(noTax.state.accounts[bank]?.cash).toEqual(money("1800"));
    expect(noTax.state.positions[credit.creditPositionId]).toBeUndefined();
    expect(authoritativeFsaRestrictedPlan(noTax.state, scope)?.balance.employeeFunded).toEqual(money("100"));
  });

  it("rejects a single cent over signed cash capacity without advancing state", () => {
    const f = fixture("439:capacity", true, { highFsa: true });
    const before = canonicalSerialize(f.opening);
    expect(() => f.post()).toThrow("FSA_ORIGINAL_PAYCHECK_INVALID");
    expect(canonicalSerialize(f.opening)).toBe(before);
  });

  it.each(["missing_original", "different_original", "missing_final", "different_final"] as const)(
    "rejects an independently published %s paycheck before any canonical write", invalidSigned => {
      const f = fixture(`439:invalid:${invalidSigned}`, true, { noPremium: true, invalidSigned });
      const before = canonicalSerialize(f.opening);
      expect(() => f.post()).toThrow();
      expect(canonicalSerialize(f.opening)).toBe(before);
    });

  it("rolls back a publication withdrawal during canonical payroll admission", () => {
    const f = fixture("439:withdraw", false);
    const before = canonicalSerialize(f.opening);
    f.withdrawAfter(5);
    expect(() => f.post()).toThrow();
    expect(canonicalSerialize(f.opening)).toBe(before);
  });

  it.each(["premium", "bank"] as const)("rejects archived compact payroll and preserves all state after independent %s loss", dependency => {
    const f = fixture(`439:compact-dependency-history:${dependency}`, false,
      { measureSourceWork: true, captureCompact: true, missingFunding: true });
    const reference = f.ref(f.payrollEvent);
    const captured = f.compactDocuments.get(reference.eventId);
    expect(qualifyFsaRestrictedEvent(reference, f.context, f.context).effect.kind).toBe("employee");
    const forecast = f.forecast();
    const detail = f.detail();
    const independent = f.reference();
    expect(canonicalSerialize(detail.state)).toBe(canonicalSerialize(independent.state));
    expect(forecast.state.accounts[bank]?.cash).toEqual(money("1350"));
    const basis = createPortableHouseholdReplayArtifact(forecast);
    const warmTransport = JSON.parse(JSON.stringify(basis));
    const warm = restorePortableHouseholdReplayArtifact(warmTransport);
    const before = canonicalSerialize(f.opening);
    const committed = canonicalSerialize(forecast.state);
    if (dependency === "premium") f.revokePremium();
    else f.changeBank("revoked");
    expect(f.compactDocuments.get(reference.eventId)).toBe(captured);
    expect(() => qualifyFsaRestrictedEvent(reference, f.context, f.context)).toThrow();
    expect(() => f.post()).toThrow();
    for (const result of [forecast, detail, independent])
      expect(() => observeAuthoritativeSourceHistory(result.state, f.runContext)).toThrow();
    expect(() => restorePortableHouseholdReplayArtifact(warmTransport)).toThrow();
    expect(() => restorePortableHouseholdReplayArtifact(JSON.parse(JSON.stringify(basis)))).toThrow();
    expect(() => replayHouseholdForecastWindow(warm, period)).toThrow();
    expect(canonicalSerialize(f.opening)).toBe(before);
    expect(canonicalSerialize(forecast.state)).toBe(committed);
  });

  it.each(["detail", "reference"] as const)("rejects compact payroll when independent BANK permission is withdrawn at the actual %s callback", mode => {
    const f = fixture(`439:compact-bank-callback:${mode}`, false, { measureSourceWork: true, captureCompact: true });
    const before = canonicalSerialize(f.opening);
    const initial = qualifyFsaRestrictedEvent(f.ref(f.payrollEvent), f.context, f.context);
    expect(initial.effect.kind).toBe("employee");
    let callbacks = 0;
    expect(() => f[mode]({ clock: { now: () => 0 },
      context: { runId: f.context.runId, dataClassification: "synthetic", modelCounts: {},
        executionLocation: "local_node", cacheState: "not_applicable" },
      sink: { record: () => { callbacks++; f.changeBank("revoked"); } },
    })).toThrow();
    expect(callbacks).toBeGreaterThan(0);
    expect(canonicalSerialize(f.opening)).toBe(before);
  });

  it.each(["forecast", "detail", "reference"] as const)("reobserves restricted payroll independently after the final %s callback", mode => {
    const f = fixture(`439:restricted-release:${mode}`, true, { noPremium: true });
    const before = canonicalSerialize(f.opening);
    let callbacks = 0;
    expect(() => f[mode]({ clock: { now: () => 0 },
      context: { runId: f.context.runId, dataClassification: "synthetic", modelCounts: {},
        executionLocation: "local_node", cacheState: "not_applicable" },
      sink: { record: () => { callbacks++; f.documents.delete(f.payrollEvent.eventId); } },
    })).toThrow(/FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED/);
    expect(callbacks).toBeGreaterThan(0);
    expect(canonicalSerialize(f.opening)).toBe(before);
  });

  it.each(["summary", "detail", "reference"] as const)("reobserves the restricted opening even without salary or medical work (%s)", mode => {
    const f = fixture(`439:state-only-release:${mode}`, true, { noPremium: true });
    const { runContext } = f;
    const kernel = compileHouseholdKernel({ executionMonths: 1, reconciledOpeningState: f.opening,
      reconciledPrimitiveState: createPrimitiveRuntimeStateStore(), scenarioIdentity: runContext.scenarioId, scenarioBindings: {} }, start);
    let callbacks = 0;
    const observer: PerformanceObserver = { clock: { now: () => 0 }, context: { runId: runContext.runId,
      dataClassification: "synthetic", modelCounts: {}, executionLocation: "local_node", cacheState: "not_applicable" },
      sink: { record: () => { callbacks++; f.documents.delete("open"); } } };
    const execute = () => mode === "reference" ? runReference({ compiled: kernel.executable, runContext }, observer)
      : mode === "detail" ? runHouseholdKernel({ kernel, runContext, resultTier: "detail" }, observer)
        : runHouseholdKernel({ kernel, runContext }, observer);
    expect(execute).toThrow(/FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED/);
    expect(callbacks).toBeGreaterThan(0);
  });

  function measureCompact(count: number, remaining: string): Readonly<Record<string, number>> {
    const cached = compactSamples.get(count);
    if (cached !== undefined) return cached;
    const setupStarted = performance.now();
    const f = fixture(`439:source-work:${count}`, true, { lifecycle: true, measureSourceWork: true });
    const snapshot = snapshotAuthoritativeCheckpoint(f.opening);
    const state = createIndexedExecutionState(f.post().state, f.meter);
    const work = f.indexWork;
    const setup = { ...work };
    const setupSource = f.sourceWork();
    const setupMs = performance.now() - setupStarted;
    const appendStarted = performance.now();
    const legacyPayroll: FsaRequest["payroll"][number][] = [{ ...f.row.contribution, status: "previously_posted", postingRef: transactionId }];
    const legacyReceipts: FsaReceipt[] = [];
    let intrinsicLegacyHistoryBytes = 0;
    let intrinsicLegacyMeasurementMs = 0;
    const medicalReads = { reads: 0, payrollRows: 0, receiptRows: 0, rawBytes: 0 };
    const medicalUnique = new Map<string, number>();
    // Opening and payroll must already have established the indexed root.
    expect(setup.executionStateIndexRebuilds ?? 0).toBe(0);
    for (let i = 0; i < count; i++) {
      const key = `work-${count}-${String(i).padStart(2, "0")}`;
      const date = (offset: number) => civilDate(new Date(Date.UTC(2026, 0, 17 + i * 3 + offset)).toISOString().slice(0, 10));
      const fundedAt = instant(`${date(0)}T08:00:00.000Z`);
      const rawGrant = grant(`grant-${key}`, "1");
      if (rawGrant.funding.kind !== "employer_grant") throw new Error("Expected independent employer funding");
      const row: FsaOriginalContribution = { ...rawGrant, effectiveAt: fundedAt, election: f.row.election,
        contribution: { ...rawGrant.contribution, ...scope, effectiveAt: date(0) },
        funding: { ...rawGrant.funding, employerId: employer, fundingOwnerId: employer } };
      const fund: FsaRestrictedOriginal = { kind: "payroll", eventId: `fund-${key}`, revisionId: "1", status: "active",
        effectiveAt: fundedAt, publishedAt: fundedAt, knownAt: fundedAt, contributionId: row.contribution.contributionId,
        request: { ...f.payrollEvent.request, request: { ...f.at(date(0)), payroll: [row.contribution], receipts: [] } },
        contributions: [row], journals: [], final: null, wageBases: [] };
      f.publishCompact(fund);
      applyFsaRestrictedStateEventAtomically(state, f.ref(fund), { ...f.context, eventAt: fundedAt });
      const legacyFundingStarted = performance.now();
      intrinsicLegacyHistoryBytes += Buffer.byteLength(canonicalSerialize({ ...f.at(date(0)),
        payroll: [...legacyPayroll, row.contribution], receipts: legacyReceipts }));
      legacyPayroll.push({ ...row.contribution, status: "previously_posted", postingRef: rawGrant.funding.grantId });
      intrinsicLegacyMeasurementMs += performance.now() - legacyFundingStarted;
      const raw = medicalSource(key, "10", date(1), date(2));
      const receipt = raw.request.receipts[0]!;
      if (receipt.payment.status !== "paid" || !receipt.decision || !receipt.destination) throw new Error("Expected independent medical original");
      const claim = { ...receipt, ...scope, memberId: person, incurredAmount: money("10"), payment: { ...receipt.payment, amount: money("10") },
        decision: { ...receipt.decision, eligibleAmount: money("10") }, destination: { ...receipt.destination,
          accountId: bank, ownerId: person, householdId: household, evidence: evidence("health_fsa_destination", bank) } };
      const request = { ...f.at(date(2)), payroll: [], receipts: [claim] };
      const original = { ...raw.original, ...scope, memberId: person, bankAccountId: bank, amount: money("10"), bankCashBefore: money("1350") };
      const deposit = { ...raw.deposit, bankAccountId: bank, ownerId: person, householdId: household, bankCashBefore: money("1340") };
      const event: FsaRestrictedOriginal = { kind: "reimbursement", eventId: `claim-${key}`, revisionId: "1", status: "active",
        effectiveAt: deposit.settledAt, publishedAt: deposit.settledAt, knownAt: deposit.settledAt, request,
        medicalProofId: original.proofId, medicalReceiptId: original.medicalReceiptId, expensePaymentId: original.expensePaymentId,
        receiptId: `fsa-cash:${encodeURIComponent(raw.sourceId)}:receipt` };
      f.publishCompact(event, original.paidAt);
      const cash = { ...raw, request, original, deposit, provenance: provenance(request).map(row => ({ ...row, publishedAt: known, knownAt: known })),
        restricted: { reference: f.ref(event), context: { runId: f.context.runId, asOf: f.context.asOf, dataCutoff: f.context.dataCutoff, eventAt: deposit.settledAt } } };
      medicalOriginals.set(cash.sourceId, cash);
      medicalReadMeters.set(cash.sourceId, source => {
        const bytes = Buffer.byteLength(canonicalSerialize(source));
        medicalReads.reads++;
        medicalReads.payrollRows += source.request.payroll.length;
        medicalReads.receiptRows += source.request.receipts.length;
        medicalReads.rawBytes += bytes;
        medicalUnique.set(source.sourceId, bytes);
      });
      if (count === 1) {
        const openingEvent = f.compactDocuments.get("open")!;
        const beforeDebit = canonicalSerialize(state);
        f.withdrawCompact("open");
        expect(() => applyRestrictedFsaMedicalOriginalAtomically(state, originalTransaction(cash), originalRegistration(cash), f.context)).toThrow();
        expect(canonicalSerialize(state)).toBe(beforeDebit);
        f.reviseCompact("open", openingEvent);
      }
      applyRestrictedFsaMedicalOriginalAtomically(state, originalTransaction(cash), originalRegistration(cash), f.context);
      expect(applyD2SettlementAtomically(state, qualifyFsaCashSource(cash, f.context), f.context).status).toBe("committed");
      const legacyClaimStarted = performance.now();
      legacyReceipts.push(claim);
      intrinsicLegacyHistoryBytes += Buffer.byteLength(canonicalSerialize({ ...request, payroll: legacyPayroll, receipts: legacyReceipts }));
      intrinsicLegacyMeasurementMs += performance.now() - legacyClaimStarted;
    }
    const appendMs = performance.now() - appendStarted - intrinsicLegacyMeasurementMs;
    expect(state.accounts[bank]?.cash).toEqual(money("1350"));
    expect(authoritativeFsaRestrictedPlan(state, scope)?.balance).toMatchObject({ employeeFunded: money("100"),
      employerFunded: money(String(count)), currentRemaining: money(remaining) });
    expect(Object.keys(state.fsaRestrictedEvents ?? {})).toHaveLength(2 + 2 * count);
    expect(work.executionStateIndexRebuilds ?? 0).toBe(setup.executionStateIndexRebuilds ?? 0);
    expect(work.fsaRestrictedHistoryEntriesChecked! - setup.fsaRestrictedHistoryEntriesChecked!).toBe(2 * count);
    const incremental = f.sourceWork();
    const restoreStarted = performance.now();
    const delta = authoritativeCheckpointDelta(state, snapshot, (a, b) => canonicalSerialize(a) === canonicalSerialize(b));
    const restored = restoreAuthoritativeCheckpointDelta(snapshot, delta);
    expect(canonicalSerialize(restored)).toBe(canonicalSerialize(state));
    const cold = createAuthoritativeState(materializeExecutionState(restored));
    expect(canonicalSerialize(cold)).toBe(canonicalSerialize(state));
    expect(authoritativeFsaRestrictedPlan(cold, scope)?.balance.currentRemaining).toEqual(money(remaining));
    expect(incremental.uniqueOriginals).toBe(2 + 2 * count);
    const afterRestore = f.sourceWork();
    const restoreMs = performance.now() - restoreStarted;
    const growth = {
      reads: afterRestore.reads - setupSource.reads + medicalReads.reads,
      payrollRows: afterRestore.payrollRows - setupSource.payrollRows + medicalReads.payrollRows,
      receiptRows: afterRestore.receiptRows - setupSource.receiptRows + medicalReads.receiptRows,
      rawBytes: afterRestore.rawBytes - setupSource.rawBytes + medicalReads.rawBytes,
      uniqueRawBytes: afterRestore.uniqueRawBytes - setupSource.uniqueRawBytes + [...medicalUnique.values()].reduce((sum, bytes) => sum + bytes, 0),
      indexedEntries: work.fsaRestrictedHistoryEntriesChecked! - setup.fsaRestrictedHistoryEntriesChecked!,
      indexedNodes: work.fsaRestrictedHistoryNodesVisited! - setup.fsaRestrictedHistoryNodesVisited!,
      restrictedArchiveBytes: Buffer.byteLength(canonicalSerialize(state.fsaRestrictedEvents)),
      postingArchiveBytes: Buffer.byteLength(canonicalSerialize(state.d2PostedTransactions)),
      deltaBytes: Buffer.byteLength(canonicalSerialize(delta)),
    };
    console.info("FSA core source work", { count, setupSource, setup, incremental, afterRestore, medicalReads, indexedWork: work, growth,
      timingMs: { setup: setupMs, append: appendMs, restore: restoreMs, intrinsicLegacyMeasurement: intrinsicLegacyMeasurementMs }, intrinsicLegacyHistoryBytes });
    if (count === 1) {
      const original = f.compactDocuments.get("fund-work-1-00")!;
      const before = canonicalSerialize(state);
      const forged = { ...original, predecessor: null };
      f.compactDocuments.set(original.original.eventId, forged);
      expect(() => createAuthoritativeState(materializeExecutionState(restored))).toThrow();
      expect(canonicalSerialize(state)).toBe(before);
      f.withdrawCompact(original.original.eventId);
      expect(() => observeAuthoritativeSourceHistory(state, f.context)).toThrow();
      expect(() => createAuthoritativeState(materializeExecutionState(restored))).toThrow();
    }
    const sample = Object.freeze(growth);
    compactSamples.set(count, sample);
    return sample;
  }

  it.each(compactCases)("records actual publisher and archive work for %s incremental funding/claim pairs", (count, remaining) => {
    measureCompact(count, remaining);
  });

  it("bounds actual compact source and canonical archive growth across doubling", () => {
    const compactGrowth = new Map(compactCases.map(([count, remaining]) => [count, measureCompact(count, remaining)]));
    expect([...compactGrowth.keys()]).toEqual([1, 12, 24]);
    for (const [count, remaining] of compactCases) expect(measureCompact(count, remaining)).toBe(compactGrowth.get(count));
    for (const [count, sample] of compactGrowth) {
      expect(Object.keys(sample)).toEqual(["reads", "payrollRows", "receiptRows", "rawBytes", "uniqueRawBytes", "indexedEntries",
        "indexedNodes", "restrictedArchiveBytes", "postingArchiveBytes", "deltaBytes"]);
      for (const [metric, value] of Object.entries(sample)) expect(value, `${count} pairs: ${metric}`).toBeGreaterThanOrEqual(0);
      // measureCompact checks exactly two indexed entries per pair before restore.
      // This cumulative sample also includes the subsequent restore and source checks.
      expect(sample.indexedEntries).toBeGreaterThanOrEqual(2 * count);
    }
    const twelve = compactGrowth.get(12)!, twentyFour = compactGrowth.get(24)!;
    for (const [metric, baseline] of Object.entries(twelve)) {
      expect(baseline, metric).toBeGreaterThan(0);
      expect(twentyFour[metric]!, metric).toBeLessThanOrEqual(baseline * 2.5);
    }
  });

  it.each([false, true])("qualifies compact terminal forfeiture, changed historical original=%s", changed => {
    const f = fixture(`439:compact-terminal:${changed}`, true, { measureSourceWork: true, extendedLifecycle: true });
    const state = f.post().state;
    const posted = { ...f.row.contribution, status: "previously_posted" as const, postingRef: transactionId,
      sourceAccountId: changed ? "changed-source-account" : f.row.contribution.sourceAccountId };
    const terminal: FsaRestrictedOriginal = { kind: "close_no_transfer", eventId: "terminal", revisionId: "1", status: "active",
      effectiveAt: closeAt, publishedAt: closeAt, knownAt: closeAt,
      request: { ...f.at("2027-04-01"), receipts: [], payroll: [posted] } };
    f.publishCompact(terminal);
    const execute = () => applyFsaRestrictedStateEventAtomically(state, f.ref(terminal), { ...f.context, eventAt: closeAt });
    if (changed) {
      const before = canonicalSerialize(state);
      expect(execute).toThrow(/Terminal compact FSA source changed/);
      expect(canonicalSerialize(state)).toBe(before);
      return;
    }
    expect(execute().effect).toMatchObject({ kind: "close", forfeiture: money("1000"), transfer: null });
    expect(authoritativeFsaRestrictedPlan(state, scope)?.balance.currentRemaining).toEqual(money("0"));
    expect(state.accounts[bank]?.cash).toEqual(money("1350"));
    expect(canonicalSerialize(createAuthoritativeState(materializeExecutionState(state)))).toBe(canonicalSerialize(state));
  });

  it.each(["same_revision_change", "changed_payroll_row", "withdrawal", "invalid_predecessor"] as const)(
    "rejects an unchanged latest compact event after %s of its active prefix", change => {
      const f = fixture(`439:compact-prefix:${change}`, true, { measureSourceWork: true, extendedLifecycle: true });
      const state = f.post().state;
      const snapshot = snapshotAuthoritativeCheckpoint(f.opening);
      const delta = authoritativeCheckpointDelta(state, snapshot, (a, b) => canonicalSerialize(a) === canonicalSerialize(b));
      const cold = materializeExecutionState(state);
      const latest = f.ref(f.payrollEvent);
      const latestContent = canonicalSerialize(f.compactDocuments.get(latest.eventId));
      const posted = { ...f.row.contribution, status: "previously_posted" as const, postingRef: transactionId };
      const terminal: FsaRestrictedOriginal = { kind: "close_no_transfer", eventId: "terminal", revisionId: "1", status: "active",
        effectiveAt: closeAt, publishedAt: closeAt, knownAt: closeAt,
        request: { ...f.at("2027-04-01"), receipts: [], payroll: [posted] } };
      f.publishCompact(terminal);
      const terminalRef = f.ref(terminal);
      const terminalContent = canonicalSerialize(f.compactDocuments.get(terminal.eventId));
      const before = canonicalSerialize(state);
      expect(qualifyFsaRestrictedEvent(latest, f.context, f.context).effect.kind).toBe("employee");
      expect(qualifyFsaRestrictedEvent(terminalRef, { ...f.context, eventAt: closeAt }).effect.kind).toBe("close");
      const opening = f.compactDocuments.get("open")!;
      if (change === "withdrawal") f.withdrawCompact("open");
      else if (change === "same_revision_change") f.reviseCompact("open", {
        ...opening, original: { ...opening.original, knownAt: opening.original.effectiveAt },
      });
      else if (change === "changed_payroll_row") {
        const event = f.compactDocuments.get(latest.eventId)!;
        if (event.original.kind !== "payroll") throw new Error("Expected compact funding original");
        const original = event.original;
        const request = original.request.request;
        f.reviseCompact(latest.eventId, { ...event, original: { ...original, request: { ...original.request,
          request: { ...request, payroll: [{ ...request.payroll[0]!, sourceAccountId: "revised-source-account" }] } } } });
      }
      else f.reviseCompact("open", { ...opening, predecessor: { eventId: "foreign", ordinal: 0, digest: "0".repeat(64) } });
      if (change !== "changed_payroll_row") expect(canonicalSerialize(f.compactDocuments.get(latest.eventId))).toBe(latestContent);
      expect(f.ref(f.payrollEvent)).toEqual(latest);
      expect(canonicalSerialize(f.compactDocuments.get(terminal.eventId))).toBe(terminalContent);
      // Check the latest source directly, before any state reader could detect
      // the earlier changed row by scanning the archived history.
      expect(() => qualifyFsaRestrictedEvent(latest, f.context, f.context)).toThrow(/active source frontier/);
      expect(() => qualifyFsaRestrictedEvent(terminalRef, { ...f.context, eventAt: closeAt })).toThrow(/active source frontier/);
      expect(() => applyFsaRestrictedStateEventAtomically(state, terminalRef, { ...f.context, eventAt: closeAt })).toThrow();
      expect(() => observeAuthoritativeSourceHistory(state, f.context)).toThrow();
      expect(() => createAuthoritativeState(cold)).toThrow();
      expect(() => restoreAuthoritativeCheckpointDelta(snapshot, delta)).toThrow();
      expect(canonicalSerialize(state)).toBe(before);
    });

  it("reobserves the compact prefix after a source-only forecast callback", () => {
    const f = fixture("439:compact-source-only-callback", true, { measureSourceWork: true, noPremium: true });
    const state = f.opening;
    const { runContext } = f;
    const kernel = compileHouseholdKernel({ executionMonths: 1, reconciledOpeningState: state,
      reconciledPrimitiveState: createPrimitiveRuntimeStateStore(), scenarioIdentity: runContext.scenarioId, scenarioBindings: {} }, start);
    let callbacks = 0;
    const observer: PerformanceObserver = { clock: { now: () => 0 }, context: { runId: runContext.runId,
      dataClassification: "synthetic", modelCounts: {}, executionLocation: "local_node", cacheState: "not_applicable" },
      sink: { record: () => { if (++callbacks === 1) f.withdrawCompact("open"); } } };
    const before = canonicalSerialize(state);
    expect(() => runHouseholdKernel({ kernel, runContext, resultTier: "detail" }, observer)).toThrow(/FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED/);
    expect(callbacks).toBeGreaterThan(0);
    expect(canonicalSerialize(state)).toBe(before);
  });

  it.each([false, true])("preserves capped carryover through cold and delta restore with existing successor=%s", activeSuccessor => {
    const f = fixture(`439:canonical-lifecycle:${activeSuccessor}`, true, { lifecycle: true, extendedLifecycle: activeSuccessor });
    const opening = snapshotAuthoritativeCheckpoint(f.opening);
    const { state } = f.post();
    const commit = (doc: FsaRestrictedOriginal, identity = scope) => {
      f.documents.set(doc.eventId, doc);
      return applyFsaRestrictedStateEventAtomically(state, { ...f.ref(doc), scope: identity }, { ...f.context, eventAt: doc.effectiveAt });
    };
    const stamp = (eventId: string, effectiveAt: typeof payday) =>
      ({ eventId, effectiveAt, publishedAt: effectiveAt, knownAt: effectiveAt, revisionId: "1", status: "active" as const });
    const postedEmployee = { ...f.row.contribution, status: "previously_posted" as const, postingRef: transactionId };
    const rawGrant = grant("canonical-grant", "25");
    if (rawGrant.funding.kind !== "employer_grant") throw new Error("Expected original employer funding");
    const grantAt = instant("2026-01-16T17:00:00.000Z");
    const grantRow = { ...rawGrant, effectiveAt: grantAt, election: f.row.election,
      contribution: { ...rawGrant.contribution, ...scope, effectiveAt: civilDate("2026-01-16") },
      funding: { ...rawGrant.funding, employerId: employer, fundingOwnerId: employer } };
    commit({ ...stamp("grant", grantAt), kind: "payroll", contributionId: "canonical-grant",
      request: { ...f.payrollEvent.request, request: { ...f.at("2026-01-16"), payroll: [postedEmployee, grantRow.contribution] } },
      contributions: [{ ...f.row, alreadyAllocated: true, contribution: postedEmployee }, grantRow],
      journals: f.payrollEvent.journals, final: null, wageBases: [] });
    expect(state.accounts[bank]!.cash).toEqual(money("1350"));
    expect(authoritativeFsaRestrictedPlan(state, scope)?.balance).toMatchObject({
      employeeFunded: money("100"), employerFunded: money("25"), currentRemaining: money("1000"),
    });
    const postedGrant = { ...grantRow.contribution, status: "previously_posted" as const, postingRef: "canonical-grant" };
    const payrollHistory = [postedEmployee, postedGrant];
    const claims: FsaReceipt[] = [];
    const originals: FsaCashSource[] = [];
    const postMedical = (key: string, amount: string, paid: string, settled: string, remaining: string, postDebit: string,
      identity: FsaIdentity, request: FsaRequest, history: FsaReceipt[], cashHistory: FsaCashSource[], priorAmount = "0") => {
      const raw = medicalSource(`canonical-${key}`, amount, paid, settled);
      const template = raw.request.receipts[0]!;
      if (template.payment.status !== "paid" || !template.decision || !template.destination || template.reimbursement?.status !== "settled")
        throw new Error("Expected paid medical facts");
      const allocations = [{ planYearId: identity.planYearId, amount: money(amount).minus(money(priorAmount)) }];
      if (request.priorCarryover && money(priorAmount).isPositive()) allocations.unshift({
        planYearId: request.priorCarryover.from.planYearId, amount: money(priorAmount),
      });
      history.push({ ...template, ...identity, memberId: person, incurredAmount: money(amount),
        payment: { ...template.payment, amount: money(amount) }, decision: { ...template.decision, eligibleAmount: money(amount) },
        reimbursement: { ...template.reimbursement, allocations },
        destination: { ...template.destination, accountId: bank, householdId: household, ownerId: person,
          evidence: { ...evidence("health_fsa_destination", bank), endExclusive: civilDate("2030-01-01"), verifiedThrough: civilDate("2029-12-31") } } });
      const sourceRequest = { ...request, evaluatedAt: civilDate(settled), historyThrough: civilDate(settled), receipts: [...history] };
      const original = { ...raw.original, ...identity, memberId: person, bankAccountId: bank,
        amount: money(amount), bankCashBefore: money("1350") };
      const deposit = { ...raw.deposit, bankAccountId: bank, householdId: household, ownerId: person, bankCashBefore: money(postDebit) };
      const event: FsaRestrictedOriginal = { ...stamp(`reimburse-${key}`, deposit.settledAt), kind: "reimbursement", request: sourceRequest,
        medicalProofId: original.proofId, medicalReceiptId: original.medicalReceiptId, expensePaymentId: original.expensePaymentId,
        receiptId: `fsa-cash:${encodeURIComponent(raw.sourceId)}:receipt` };
      f.documents.set(event.eventId, event);
      const restrictedContext = { ...f.context, eventAt: deposit.settledAt };
      const cash = { ...raw, request: sourceRequest, provenance: provenance(sourceRequest).map(row =>
        ({ ...row, publishedAt: known, knownAt: known })), original, deposit,
        restricted: { reference: { ...f.ref(event), scope: identity }, context: { runId: restrictedContext.runId, eventAt: restrictedContext.eventAt,
          asOf: restrictedContext.asOf, dataCutoff: restrictedContext.dataCutoff } } };
      medicalOriginals.set(cash.sourceId, cash);
      cashHistory.push(cash);
      const reimbursement = qualifyFsaCashSource(cash, f.context);
      qualifyFsaCashOriginal(cash, f.context);
      applyRestrictedFsaMedicalOriginalAtomically(state, originalTransaction(cash), originalRegistration(cash), f.context);
      expect(state.accounts[bank]!.cash).toEqual(money(postDebit));
      const before = canonicalSerialize(state);
      f.documents.delete(event.eventId);
      expect(() => applyD2SettlementAtomically(state, reimbursement, f.context)).toThrow();
      expect(canonicalSerialize(state)).toBe(before);
      f.documents.set(event.eventId, event);
      expect(applyD2SettlementAtomically(state, reimbursement, f.context).status).toBe("committed");
      expect(state.accounts[bank]!.cash).toEqual(money("1350"));
      expect(authoritativeFsaRestrictedPlan(state, identity)?.balance.currentRemaining).toEqual(money(remaining));
    };
    for (const [key, amount, paid, settled, remaining, postDebit] of [
      ["first", "200", "2026-01-20", "2026-01-22", "800", "1150"],
      ["second", "620", "2026-03-10", "2026-03-12", "180", "730"],
    ] as const) postMedical(key, amount, paid, settled, remaining, postDebit, scope,
      { ...f.at(settled), payroll: payrollHistory }, claims, originals);
    const thirdScope = { ...scope, planYearId: "2028" };
    const thirdYear = { start: civilDate("2028-01-01"), endExclusive: civilDate("2029-01-01") };
    const futureEvidence = (family: string, subject: string) => ({ ...evidence(family, subject),
      endExclusive: civilDate("2030-01-01"), verifiedThrough: civilDate("2029-12-31") });
    const successorPlan: FsaPlan = { ...f.year, ...successorScope, period: successorYear, coverage: successorYear,
      planEvidence: futureEvidence("health_fsa_plan", fsaScopeId(successorScope)),
      yearEnd: activeSuccessor ? { kind: "carryover", planCap: money("100"), legalCap: money("150"), nextEnrollment: {
        ...thirdScope, period: thirdYear, enrolled: true, evidence: futureEvidence("health_fsa_next_enrollment", fsaScopeId(thirdScope)),
      } } : { kind: "forfeiture" },
      submitEndExclusive: civilDate("2028-04-01"), law: { ...f.year.law!, planYearId: "2027", evidence: futureEvidence("health_fsa_law", "2027") },
      members: [{ memberId: person, coverage: successorYear,
        evidence: futureEvidence("health_fsa_member", [fsaScopeId(successorScope), person].map(encodeURIComponent).join("/")) }] };
    let successorRequest: FsaRequest = { ...f.at("2027-04-01"), plan: successorPlan,
      historyEvidence: futureEvidence("health_fsa_complete_history", fsaScopeId(successorScope)) };
    const successorClaims: FsaReceipt[] = [], successorOriginals: FsaCashSource[] = [];
    if (activeSuccessor) {
      const successorStart = instant("2027-01-01T00:00:00.000Z");
      commit({ ...stamp("successor-open", successorStart), kind: "open", request: { ...successorRequest,
        evaluatedAt: civilDate("2027-01-01"), historyThrough: civilDate("2027-01-01") } }, successorScope);
      const successorGrant = grant("successor-grant", "25");
      if (successorGrant.funding.kind !== "employer_grant" || !successorPlan.planEvidence || !successorPlan.law)
        throw new Error("Expected successor funding and plan originals");
      const extended = (sourceId: string) => ({ ...window(sourceId), effectiveUntil: instant("2028-01-01T00:00:00.000Z") });
      const at = instant("2027-01-15T17:00:00.000Z");
      const row: FsaOriginalContribution = { ...successorGrant, effectiveAt: at,
        ref: extended("successor-grant"), authorization: extended("successor-grant-authorization"),
        election: { ...successorGrant.election, scope: successorScope, memberId: person, annualEmployee: successorPlan.annualElection,
          annualEmployer: successorPlan.employerContribution, evidence: extended("successor-election") },
        contribution: { ...successorGrant.contribution, ...successorScope, effectiveAt: civilDate("2027-01-15"),
          evidence: futureEvidence("health_fsa_payroll", successorGrant.contribution.contributionId) },
        funding: { ...successorGrant.funding, employerId: employer, fundingOwnerId: employer, evidence: extended("successor-funding") } };
      commit({ ...stamp("successor-funding", at), kind: "payroll", contributionId: row.contribution.contributionId,
        request: { ref: extended("successor-request"), planRef: extended(successorPlan.planEvidence.ruleSnapshotId),
          lawRef: extended(successorPlan.law.evidence.ruleSnapshotId), request: { ...successorRequest,
            evaluatedAt: civilDate("2027-01-15"), historyThrough: civilDate("2027-01-15"), payroll: [row.contribution] } },
        contributions: [row], journals: [], final: null, wageBases: [] }, successorScope);
      successorRequest = { ...successorRequest, payroll: [{ ...row.contribution, status: "previously_posted", postingRef: "successor-grant" }] };
      postMedical("successor", "200", "2027-02-10", "2027-02-12", "800", "1150", successorScope,
        successorRequest, successorClaims, successorOriginals);
      successorRequest = { ...successorRequest, receipts: [...successorClaims] };
      expect(authoritativeFsaRestrictedPlan(state, successorScope)?.balance).toMatchObject({
        employerFunded: money("25"), currentRemaining: money("800"), priorRemaining: money("0"),
      });
      expect(authoritativeFsaOpeningTransfer(state, "canonical-transfer")).toBeUndefined();
    }
    const priorRequest = { ...f.at("2027-04-01"), receipts: claims, payroll: payrollHistory };
    const publishers = { plan: "employer", election: "employer", calendar: "employer", law: "law", yearEnd: "employer",
      carryoverLaw: "law", termination: "employer", enrollment: "employer", history: "plan-administrator", claims: "plan-administrator",
      paid: "medical-bank", reimbursed: "deposit-bank", payroll: "payroll", closeout: "plan-administrator", transfers: "plan-administrator" };
    const chain = { publisherId: `439-payroll-cash-closeout:${activeSuccessor}`, chainId: "2026-2027" };
    let changedPaidTime = false, available = true;
    const chainProvider = (publisherId: string, previous: FsaRequest, next: FsaRequest, previousCash: readonly FsaCashSource[],
      nextCash: readonly FsaCashSource[], transferId: string, publishedAt: typeof closeAt) => registerFsaYearChainOriginalProvider({ publisherId, publishers, read: query => {
      if (!available) return undefined;
      const prior = query.year === "prior";
      const raw = prior ? previous : next;
      const { plan } = raw;
      if (!raw.historyEvidence || !plan.law || !plan.yearEnd || !plan.termination)
        throw new Error("Expected complete original plan-year facts");
      const identity = { householdId: plan.householdId, personId: plan.personId, employerId: plan.employerId, planId: plan.planId, planYearId: plan.planYearId };
      const subject = fsaScopeId(identity);
      const bankFacts = (prior ? previousCash : nextCash).map(({ original, deposit }) => ({
        proofId: original.proofId, receiptId: original.medicalReceiptId, memberId: person, accountId: bank,
        ownerId: person, householdBank: false, amount: original.amount, original, deposit,
      }));
      const values: FsaYearOriginalRoles = {
        plan: { instrumentFamily: plan.instrumentFamily, planEvidence: plan.planEvidence, planElectionLimit: plan.planElectionLimit,
          planEmployerLimit: plan.planEmployerLimit, uniformCoverage: plan.uniformCoverage,
          allocationPolicy: plan.allocationPolicy, submitEndExclusive: plan.submitEndExclusive },
        election: { annualElection: plan.annualElection, employerContribution: plan.employerContribution },
        calendar: futureEvidence("health_fsa_calendar", subject), law: plan.law, yearEnd: plan.yearEnd,
        carryoverLaw: plan.yearEnd.kind === "carryover" ? { planYearId: plan.planYearId, planCap: plan.yearEnd.planCap, legalCap: plan.yearEnd.legalCap,
          evidence: futureEvidence("health_fsa_carryover_law", subject) } : null,
        termination: plan.termination, enrollment: { coverage: plan.coverage, members: plan.members, enrolledAtStart: true },
        history: { through: raw.historyThrough, evidence: raw.historyEvidence }, claims: raw.receipts, payroll: raw.payroll,
        paid: bankFacts.map(({ original, deposit: _deposit, ...facts }) => ({ ...facts, bankEventId: original.expensePaymentId,
          paymentRef: original.expensePaymentId, payeeId: original.payeeId,
          occurredAt: changedPaidTime && (activeSuccessor ? !prior : prior)
            ? instant(`${original.paidAt.slice(0, 10)}T00:00:01.000Z`) : original.paidAt })),
        reimbursed: bankFacts.map(({ original, deposit, ...facts }) => {
          const claim = raw.receipts.find(receipt => receipt.proofId === original.proofId);
          if (claim?.reimbursement?.status !== "settled" || !claim.reimbursement.settlementId) throw new Error("Expected settled original");
          return { ...facts, bankEventId: deposit.paymentId, employerId: employer, occurredAt: deposit.settledAt,
            settlementId: claim.reimbursement.settlementId };
        }),
        transfers: { proposedTransferId: transferId, openingTransfer: raw.priorCarryover, competing: [] }, closeout: null,
      };
      const rows = <R extends FsaYearOriginalRole>(role: R): readonly FsaYearOriginal<R>[] => [{
          publisherId: publishers[role], scope: identity, period: plan.period, sourceId: `${subject}:${role}`,
          revisionId: "1", version: "synthetic/v1", replaces: null, publishedAt, knownAt: publishedAt,
          effectiveAt: publishedAt, originalContent: `synthetic original ${role}`, status: "published", value: values[role],
        }];
      return { version: "fsa-year-original-inventory/v1", complete: true, query, scope: identity, period: plan.period,
        roles: { plan: rows("plan"), election: rows("election"), calendar: rows("calendar"), law: rows("law"),
          yearEnd: rows("yearEnd"), carryoverLaw: rows("carryoverLaw"), termination: rows("termination"),
          enrollment: rows("enrollment"), history: rows("history"), claims: rows("claims"), paid: rows("paid"),
          reimbursed: rows("reimbursed"), payroll: rows("payroll"), closeout: rows("closeout"), transfers: rows("transfers") } };
    } });
    const chainOwner = chainProvider(chain.publisherId, priorRequest, successorRequest, [...originals], [...successorOriginals], "canonical-transfer", closeAt);
    const closeout = chainOwner.closeoutInputs(chain, f.context, civilDate("2027-04-01"));
    if (!closeout) throw new Error("Missing independently sourced closeout");
    const beforeClose = canonicalSerialize(state.identities.postedTransactionIds);
    const closeDocument = { ...stamp("close", closeAt), kind: "close" as const, closeout,
      transferEvidence: futureEvidence("health_fsa_finalized_carryover", "canonical-transfer") };
    const beforeRejectedClose = canonicalSerialize(state);
    available = false;
    expect(() => commit(closeDocument)).toThrow();
    expect(canonicalSerialize(state)).toBe(beforeRejectedClose);
    available = true;
    changedPaidTime = true;
    expect(() => commit(closeDocument)).toThrow();
    expect(canonicalSerialize(state)).toBe(beforeRejectedClose);
    const forgedTime = chainOwner.closeoutInputs(chain, f.context, civilDate("2027-04-01"));
    if (!forgedTime) throw new Error("Expected civil-date-consistent but instant-mismatched original");
    expect(() => commit({ ...closeDocument, closeout: forgedTime })).toThrow(/paid/);
    expect(canonicalSerialize(state)).toBe(beforeRejectedClose);
    changedPaidTime = false;
    const close = commit(closeDocument);
    expect(close.effect).toMatchObject({ kind: "close", transfer: { amount: money("100") }, forfeiture: money("80") });
    const transfer = authoritativeFsaOpeningTransfer(state, "canonical-transfer")!;
    if (!activeSuccessor) expect(commit({ ...stamp("successor", closeAt), kind: "open",
      request: { ...successorRequest, priorCarryover: transfer } }, successorScope).balance.priorRemaining).toEqual(money("100"));
    else expect(authoritativeFsaRestrictedPlan(state, successorScope)?.balance).toMatchObject({
      employerFunded: money("25"), currentRemaining: money("800"), priorRemaining: money("100"),
    });
    expect(state.accounts[bank]!.cash).toEqual(money("1350"));
    expect(canonicalSerialize(state.identities.postedTransactionIds)).toBe(beforeClose);
    expect(state.positions[position]!.carryingValue).toEqual(money("100"));
    if (activeSuccessor) {
      const successorAfterClose = { ...successorRequest, priorCarryover: transfer };
      postMedical("successor-after-close", "150", "2027-05-10", "2027-05-12", "750", "1200", successorScope,
        successorAfterClose, successorClaims, successorOriginals, "100");
      expect(authoritativeFsaRestrictedPlan(state, successorScope)?.balance).toMatchObject({
        employerFunded: money("25"), currentRemaining: money("750"), priorRemaining: money("0"),
      });
      const thirdPlan: FsaPlan = { ...successorPlan, ...thirdScope, period: thirdYear, coverage: thirdYear,
        planEvidence: futureEvidence("health_fsa_plan", fsaScopeId(thirdScope)), yearEnd: { kind: "forfeiture" },
        submitEndExclusive: civilDate("2029-04-01"), law: { ...successorPlan.law!, planYearId: "2028", evidence: futureEvidence("health_fsa_law", "2028") },
        members: [{ memberId: person, coverage: thirdYear, evidence: futureEvidence("health_fsa_member", [fsaScopeId(thirdScope), person].map(encodeURIComponent).join("/")) }] };
      const thirdRequest: FsaRequest = { ...request(), plan: thirdPlan, evaluatedAt: civilDate("2028-04-01"), historyThrough: civilDate("2028-04-01"),
        historyEvidence: futureEvidence("health_fsa_complete_history", fsaScopeId(thirdScope)) };
      const successorCloseRequest: FsaRequest = { ...successorAfterClose, receipts: [...successorClaims],
        evaluatedAt: civilDate("2028-04-01"), historyThrough: civilDate("2028-04-01") };
      const thirdCloseAt = instant("2028-04-01T18:00:00.000Z");
      const thirdChain = { publisherId: `${chain.publisherId}:third`, chainId: "2027-2028" };
      const thirdOwner = chainProvider(thirdChain.publisherId, successorCloseRequest, thirdRequest, [...successorOriginals], [], "third-transfer", thirdCloseAt);
      const thirdCloseout = thirdOwner.closeoutInputs(thirdChain, f.context, civilDate("2028-04-01"));
      if (!thirdCloseout) throw new Error("Expected independent third-year closeout");
      const beforeThird = canonicalSerialize(state.identities.postedTransactionIds);
      expect(commit({ ...stamp("successor-close", thirdCloseAt), kind: "close", closeout: thirdCloseout,
        transferEvidence: futureEvidence("health_fsa_finalized_carryover", "third-transfer") }, successorScope).effect)
        .toMatchObject({ kind: "close", transfer: { amount: money("100") }, forfeiture: money("650") });
      const thirdTransfer = authoritativeFsaOpeningTransfer(state, "third-transfer");
      if (!thirdTransfer) throw new Error("Expected actual successor closeout transfer");
      commit({ ...stamp("third-open", thirdCloseAt), kind: "open", request: { ...thirdRequest, priorCarryover: thirdTransfer } }, thirdScope);
      expect(state.accounts[bank]!.cash).toEqual(money("1350"));
      expect(canonicalSerialize(state.identities.postedTransactionIds)).toBe(beforeThird);
      expect(authoritativeFsaRestrictedPlan(state, thirdScope)?.balance.priorRemaining).toEqual(money("100"));
    }
    const delta = authoritativeCheckpointDelta(state, opening, (a, b) => canonicalSerialize(a) === canonicalSerialize(b));
    for (const restored of [materializeExecutionState(state), createAuthoritativeState(state), restoreAuthoritativeCheckpointDelta(opening, delta)]) {
      expect(authoritativeFsaRestrictedPlan(restored, activeSuccessor ? thirdScope : successorScope)?.balance.priorRemaining).toEqual(money("100"));
      expect(authoritativeFsaOpeningTransfer(restored, "canonical-transfer")).toEqual(transfer);
      expect(canonicalSerialize(restored)).toBe(canonicalSerialize(state));
    }
    const clone = cloneAuthoritativeState(state);
    const repeated = qualifyFsaCashSource(originals[0]!, f.context);
    expect(applyD2SettlementAtomically(clone, repeated, f.context).status).toBe("already_committed");
    expect(canonicalSerialize(clone)).toBe(canonicalSerialize(state));
  });
});
