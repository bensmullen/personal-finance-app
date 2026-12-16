import { createHash } from "node:crypto";
import { serialize } from "node:v8";
import { describe, expect, it } from "vitest";
import { compileHouseholdKernelForRun, restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { inspectMonthlyMoney } from "../../../../src/application/monthlyMoney.js";
import { idempotencyKey } from "../../../../src/identity/index.js";
import { consumerHelocChargeLiabilityId, createAuthoritativeState, observeAuthoritativeSourceHistory, type D2PostedTransactionProof } from "../../../../src/state/index.js";
import { accountingTransactionId } from "../../../../src/accounting/index.js";
import type { ConsumerDebtBankOriginal } from "../../../../src/simulation/d2/integration/b1Shared/bank.js";
import type { ConsumerHelocDrawOriginal } from "../../../../src/simulation/d2/integration/b1Shared/helocDraw.js";
import type { CompactConsumerHelocObligationOriginal, ConsumerHelocObligationOriginal, ConsumerHelocPaymentOriginal }
  from "../../../../src/simulation/d2/integration/b1Shared/helocService.js";
import { registerConsumerDebtPublisher } from "../../../../src/simulation/d2/integration/b1Shared/originals.js";
import type { ConsumerDebtOriginalQuery } from "../../../../src/simulation/d2/integration/b1Shared/references.js";
import type { PostedPrincipal } from "../../../../src/simulation/d2/debt/heloc/phaseServicing.js";
import { replayHouseholdForecastWindow, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, Money, USD } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { original } from "../helocServicePort/scenario.js";
import { workerRequest } from "./workerFixture.js";

const hash = (payload: string) => `sha256:${createHash("sha256").update(payload).digest("hex")}`;
const bytes = (payload: string) => new TextEncoder().encode(payload).byteLength;
const expected = {
  1: { principal: "990", cash: "1984.9", expenses: "5.1" },
  12: { principal: "880", cash: "1818.8", expenses: "5.1" },
  24: { principal: "760", cash: "1637.6", expenses: "5.1" },
};

function installFixture(months: 1 | 12 | 24,
  mode: "compact" | "legacy" | "omitted" | "substituted" | "wrong_boundary" | "no_bank" | "no_payment" | "short_cent" |
    "principal_only" | "balloon" | "commit_change" | "bank_missing" | "reused_funding" | "mixed_archive" | "mixed_reused_funding",
  series = mode as string) {
  const message = workerRequest(months, true, { start: "2026-02-01", balance: "1000", observeAtEnd: true,
    ...(mode === "short_cent" ? { bankOpening: "15.09" } : {}) });
  const compiler = message.request.compiler.liabilities!;
  const initial = compiler.consumerDebtSources![0]!;
  const binding = { ...initial, issuer: { ...initial.issuer, publisherId: `${initial.issuer.publisherId}-${series}` },
    bank: { ...initial.bank, publisherId: `${initial.bank.publisherId}-${series}` } };
  const request = { ...message.request, compiler: { ...message.request.compiler,
    liabilities: { ...compiler, consumerDebtSources: [binding] } } };
  const start = instant("2026-02-01T00:00:00.000Z"), end = instant(`${compiler.simulationEnd}T00:00:00.000Z`);
  const lineClose = civilDate("2026-01-01"), maturity = civilDate(mode === "balloon" ? "2026-02-01" : "2035-01-01");
  const documents = new Map<string, { due: CompactConsumerHelocObligationOriginal | ConsumerHelocObligationOriginal;
    payment: ConsumerHelocPaymentOriginal; bank: ConsumerDebtBankOriginal; publishedAt: typeof start }>();
  const scope = [binding.liabilityId, binding.householdId, binding.personId, binding.legalOwnerId, binding.bankAccountId,
    binding.issuerId, binding.issuerAccountId, binding.issuer.publisherId, binding.issuer.locator];
  const genesis = hash(JSON.stringify(["b1-heloc-principal-checkpoint/v1", scope]));
  let root = genesis;
  const legacyRows: PostedPrincipal[] = [];
  let offeredRows = 0;
  const revision = (data: unknown, publishedAt: typeof start) => ({ status: "active" as const, revisionId: "1", publishedAt,
    knownAt: publishedAt, effectiveFrom: start, effectiveUntil: end, original: data });
  for (let i = 0; i < months; i++) {
    const interest = mode === "principal_only" ? "0" : "5.10";
    const raw = original("compact-example", interest, i).request;
    const source = { ...raw.line.source, householdId: binding.householdId, personId: binding.personId,
      lineId: binding.issuerAccountId, liabilityAccountId: binding.liabilityId, bankAccountId: binding.bankAccountId };
    const period = raw.line.period;
    const publishedAt = instant(`${period.endExclusive}T00:00:00.000Z`);
    // In this fixture the independently authorized debit is at the opening
    // boundary of the following accrual period.
    const postedAt = publishedAt;
    const phase = { start: lineClose, endExclusive: maturity, kind: mode === "balloon" ? "balloon" as const : "amortizing" as const };
    const opening = money(String(1000 - i * 10)), closing = money(mode === "balloon" ? "0" : String(990 - i * 10));
    const principal = opening.minus(closing);
    const fee = money(mode === "balloon" ? "2" : "0");
    const gross = principal.plus(money(interest)).plus(fee);
    const line = { ...raw.line, source, householdId: binding.householdId, ownerId: binding.legalOwnerId, borrowerId: binding.personId,
      lineId: binding.issuerAccountId, liabilityAccountId: binding.liabilityId, bankAccountId: binding.bankAccountId,
      openingPrincipal: opening, closedAt: lineClose, maturityAt: maturity, drawWindow: { ...raw.line.drawWindow, endExclusive: lineClose },
      phases: [{ ...raw.line.phases[0]!, endExclusive: lineClose }, phase],
      interest: { ...raw.line.interest, source } };
    const terms = raw.terms!;
    const quote = terms.issuerQuote!;
    const quoteSource = { ...source, publishedAt: quote.source.publishedAt, asOf: quote.source.asOf, sourcePublication: quote.source.sourcePublication };
    const sourcedTerms = { ...terms, source, phase, total: gross, openingPrincipal: opening, closingPrincipal: closing,
      allocation: { source: quoteSource, interest: money(interest), principal },
      issuerQuote: { ...quote, documentId: `contractual-service-${i}`, source: quoteSource, issuerId: binding.issuerId,
        householdId: binding.householdId, borrowerId: binding.personId, lineId: binding.issuerAccountId, liabilityAccountId: binding.liabilityId,
        bankAccountId: binding.bankAccountId, openingPrincipal: opening, closingPrincipal: closing, principal, fees: fee, total: gross },
      finalQuote: mode === "balloon" ? { source, dueAt: period.endExclusive, principal, interest: money(interest), fee: { amount: fee, source } } : null };
    const checkpoint = { ...raw.checkpoint, originalPrincipal: money("1000"), closingPrincipal: opening, originalSource: source, source,
      closingAt: mode === "wrong_boundary" && i === 1 ? period.endExclusive : period.start };
    const obligation = { issuerId: binding.issuerId, effectiveAt: postedAt,
      feeNature: mode === "balloon" ? "documented_service_expense" as const : "none" as const };
    const { history: _history, ...checkpointHeader } = checkpoint;
    const legacy = mode === "legacy" || (mode === "mixed_archive" || mode === "mixed_reused_funding") && i === 0;
    const due: CompactConsumerHelocObligationOriginal | ConsumerHelocObligationOriginal = legacy
      ? { ...obligation, version: "b1-heloc-obligation-document/v1", request: { line, terms: sourcedTerms,
        checkpoint: { ...checkpoint, history: [...legacyRows] } } }
      : { ...obligation, version: "b1-heloc-obligation-document/v2", request: { line, terms: sourcedTerms, checkpoint: {
        ...checkpointHeader, version: "b1-heloc-principal-checkpoint/v1", count: mode === "omitted" && i === 1 ? 0 : i,
        commitment: mode === "substituted" && i === 1 ? hash("substituted prior evidence") : root,
      } } };
    const operationId = `issuer-service:${i}`, issuerAuthorizationId = `issuer-authorization:${i}`, bankId = `bank-authorization:${i}`;
    const payment: ConsumerHelocPaymentOriginal = { version: "b1-heloc-payment-document/v1", effectiveAt: postedAt, issuerId: binding.issuerId,
      payment: { ...raw.payment, operationId, claimId: `heloc/${binding.issuerAccountId}/${period.start}/${period.endExclusive}/service`,
        actorId: binding.personId, bankAccountId: binding.bankAccountId, amount: gross, source,
        authorization: { authorizationId: issuerAuthorizationId, source },
        funding: { ...raw.payment.funding!, source, fundingId: `funding:${mode === "reused_funding" || mode === "mixed_reused_funding" ? 0 : i}`, amount: gross } } };
    const bank: ConsumerDebtBankOriginal = { householdId: binding.householdId, personId: binding.personId, accountId: binding.bankAccountId,
      accountOwnerId: binding.legalOwnerId, accountKind: "checking", authorization: { authorizationId: bankId, eventId: operationId,
        eventAt: postedAt, direction: "debit", amount: gross } };
    const digest = (row: unknown) => hash(canonicalSerialize([revision(row, publishedAt)]));
    const transactionId = `heloc-service-posting:${operationId}`;
    root = hash(JSON.stringify([root, transactionId, operationId, postedAt, "debit", "USD", principal.amount.toString(),
      gross.amount.toString(), issuerAuthorizationId, bankId, digest(payment), digest(bank), digest(due)]));
    offeredRows += legacyRows.length;
    if (legacy) legacyRows.push({ postingId: transactionId, operationId, authorizationId: issuerAuthorizationId,
      claimId: payment.payment.claimId, fundingId: payment.payment.funding!.fundingId, effectiveAt: period.endExclusive,
      sequence: 0, kind: "principal_repayment", principal, interest: money(interest), cash: gross, source, evidenceKind: "canonical_posting" });
    documents.set(postedAt.slice(0, 10), { due, payment, bank, publishedAt });
  }
  const read = { issuer: 0, bank: 0 };
  let withdrawal = false;
  let issuerWithdrawal = false;
  let revisedPayment = false;
  for (const kind of ["issuer", "bank"] as const) registerConsumerDebtPublisher({ kind, publisherId: binding[kind].publisherId,
    read(query: ConsumerDebtOriginalQuery) {
      read[kind]++;
      const selected = documents.get(query.eventAt.slice(0, 10));
      if (mode === "bank_missing" && kind === "bank" && read.bank >= 2) return undefined;
      if (selected === undefined || ((withdrawal || (kind === "issuer" && issuerWithdrawal)) && query.eventAt === start) || query.run.runId !== request.runIdentity ||
          query.run.simulationStart !== start || query.run.simulationEnd !== end || query.run.asOf !== end || query.run.dataCutoff !== end) return undefined;
      const payment = revisedPayment ? { ...selected.payment, payment: { ...selected.payment.payment,
        funding: { ...selected.payment.payment.funding!, fundingId: "revised-payment-funding" } } } : selected.payment;
      const data = kind === "bank" ? mode === "no_bank" ? undefined : selected.bank :
        query.issuerPurpose === "heloc_service" ? selected.due : query.issuerPurpose === "heloc_payment" && mode !== "no_payment" ? payment : undefined;
      if (mode === "commit_change" && kind === "bank" && read.bank === 2) issuerWithdrawal = true;
      return data === undefined ? undefined : { version: "b1-debt-original-inventory/v1", kind, query, checkedAt: end,
        completeThrough: end, completeness: "complete", revisions: [revision(data, selected.publishedAt)] };
    } });
  return { message: { ...message, request, fingerprint: calculationFingerprint("baseline_forecast", message.model, request) },
    read, offeredRows, originalBytes: bytes(canonicalSerialize([...documents.values()])),
    withdraw: () => { withdrawal = true; }, revisePayment: () => { revisedPayment = true; } };
}

function execute(fixture: ReturnType<typeof installFixture>) {
  const output = executeForecastWorkerRequest(fixture.message, { now: () => 0 });
  if (output.outcome !== "result" || !("points" in output.result)) throw new Error(JSON.stringify(output));
  return { output, points: output.result.points };
}

describe("independent compact HELOC principal checkpoints", () => {
  it.each([1, 12, 24] as const)("matches literal principal-changing installments and restores the selected window at %i months", months => {
    const fixture = installFixture(months, "compact");
    const { output, points } = execute(fixture);
    expect(points).toHaveLength(months);
    expect(points.at(-1)).toMatchObject({ cash: { amount: expected[months].cash }, liabilities: { amount: expected[months].principal },
      statementExpenses: { amount: expected[months].expenses } });
    const basis = householdEvidenceProof(points)!;
    const restored = restoreHouseholdForecastEvidence(structuredClone(basis), fixture.message.model);
    const tail = restored.periods.at(-1)!.period;
    const first = replayHouseholdForecastWindow(restored, tail);
    expect(replayHouseholdForecastWindow(restored, tail).periods).toEqual(first.periods);
    expect(Object.keys(first.state.d2PostedTransactions ?? {})).toHaveLength(months * 2);
    expect(Object.values(first.state.obligations)).toHaveLength(months);
    expect(Object.values(first.state.obligations).every(claim => claim.outstandingAmount.isZero())).toBe(true);
    const binding = fixture.message.request.compiler.liabilities!.consumerDebtSources![0]!;
    const dates = { 1: ["2026-01-01", "2026-02-01"], 12: ["2026-12-01", "2027-01-01"], 24: ["2027-12-01", "2028-01-01"] };
    const [accrualStart, dueDate] = dates[months];
    const claimId = `heloc/${binding.issuerAccountId}/${accrualStart}/${dueDate}/service`;
    const recognitionId = accountingTransactionId(`${claimId}/recognize`);
    const settlementId = accountingTransactionId(`heloc-service-posting:issuer-service:${months - 1}`);
    const charge = consumerHelocChargeLiabilityId(binding.liabilityId);
    const journal = first.periods[0]!.transactions;
    expect(journal.map(tx => tx.id).sort()).toEqual([recognitionId, settlementId].sort());
    const assertJournal = (transactions: typeof journal) => {
      expect(transactions).toHaveLength(2);
      const legs = (id: typeof recognitionId) => {
        const tx = transactions.find(row => row.id === id)!;
        expect(tx.date).toBe(`${dueDate}T00:00:00.000Z`);
        return tx.legs.map(leg => [leg.type, leg.posting, leg.amount.amount.toString(), leg.amount.currency.code,
          leg.type === "cash" ? leg.accountId : leg.entityId]);
      };
      expect(legs(recognitionId)).toEqual([["expense", "debit", "5.1", "USD", undefined], ["liability", "credit", "5.1", "USD", charge]]);
      expect(legs(settlementId)).toEqual([["liability", "debit", "10", "USD", binding.liabilityId],
        ["liability", "debit", "5.1", "USD", charge], ["cash", "credit", "15.1", "USD", binding.bankAccountId]]);
    };
    assertJournal(journal);
    const archive = first.state.d2PostedTransactions!;
    expect(archive[recognitionId]).toMatchObject({ transaction: journal.find(tx => tx.id === recognitionId),
      registration: { role: "original", helocJournalOrdinal: months * 2 - 1, evidence: { claim: { claimId, recognitionId } } } });
    expect(archive[settlementId]).toMatchObject({ transaction: journal.find(tx => tx.id === settlementId),
      registration: { role: "settlement", helocJournalOrdinal: months * 2, evidence: {
        priorTransactionId: recognitionId, claim: { claimId, recognitionId, settlementId },
      } } });
    expect(Object.values(first.state.obligations).find(row => row.id === claimId)).toMatchObject({
      originatingRecognitionId: recognitionId, settlementIds: [settlementId],
    });
    if (months === 1) {
      const reference = runReference({ compiled: restored.replay.kernel.executable, runContext: restored.replay.runContext });
      assertJournal(reference.periods[0]!.transactions);
      expect(canonicalSerialize(reference.state)).toBe(canonicalSerialize(first.state));
    }
    expect(inspectMonthlyMoney(points.at(-1)!, fixture.message.model)).toMatchObject({ cashChange: "-15.1" });
    expect(output.records.some(record => (record.resources?.structuralCounters?.consumerHelocPrincipalRowsAppended ?? 0) >= months)).toBe(true);
    expect(() => replayHouseholdForecastWindow(restored, tail, undefined, phase => {
      if (phase === "replay_verified") fixture.withdraw();
    })).toThrow();
  });

  it.each(["omitted", "substituted", "wrong_boundary"] as const)("does not admit a %s prefix", mode => {
    const { points, output } = execute(installFixture(12, mode));
    if (mode === "wrong_boundary") {
      expect(points[1]).toMatchObject({ cash: { amount: "1984.9" }, liabilities: { amount: "990" },
        statementExpenses: { amount: "0" }, operatingCashFlow: { amount: "0" } });
      expect(output.result).toMatchObject({ diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: "B1_HELOC_S7_INCOMPLETE" }),
      ]) });
    } else {
      expect(points).toHaveLength(1);
      expect(points[0]).toMatchObject({ cash: { amount: "1984.9" }, liabilities: { amount: "990" } });
    }
  });

  it.each([
    ["no_bank", "2000", "1005.1", "5.1"],
    ["no_payment", "2000", "1005.1", "5.1"],
    ["short_cent", "15.09", "1005.1", "5.1"],
    ["principal_only", "1990", "990", "0"],
    ["balloon", "992.9", "0", "7.1"],
  ] as const)("keeps recognition and funding independent for %s", (mode, cash, liability, expense) => {
    const { points } = execute(installFixture(1, mode));
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ cash: { amount: cash }, liabilities: { amount: liability }, statementExpenses: { amount: expense } });
  });

  it("rolls back a later installment that reuses prior issuer funding identity", () => {
    const { points } = execute(installFixture(12, "reused_funding"));
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ cash: { amount: "1984.9" }, liabilities: { amount: "990" } });
  });

  it("restores an ordered principal prefix with an earlier legacy posting and rejects its reused funding identity", () => {
    const fixture = installFixture(12, "mixed_archive");
    const { points } = execute(fixture);
    expect(points.at(-1)).toMatchObject({ cash: { amount: "1818.8" }, liabilities: { amount: "880" } });
    const basis = structuredClone(householdEvidenceProof(points)!);
    const restored = restoreHouseholdForecastEvidence(basis, fixture.message.model);
    const tail = restored.periods.at(-1)!.period;
    const { state } = replayHouseholdForecastWindow(restored, tail);
    expect(state.d2PostedTransactions?.["heloc-service-posting:issuer-service:0" as keyof typeof state.d2PostedTransactions]?.registration)
      .toMatchObject({ evidence: { version: "b1-debt-posting/v2" } });
    expect(restoreHouseholdForecastEvidence(basis, fixture.message.model)).toBe(restored);
    const refused = execute(installFixture(12, "mixed_reused_funding"));
    expect(refused.points).toHaveLength(1);
    expect(refused.points[0]).toMatchObject({ cash: { amount: "1984.9" }, liabilities: { amount: "990" } });
  });

  it("requalifies the committed original independently of an unposted payment revision", () => {
    const fixture = installFixture(1, "no_bank", "unposted-payment-revision");
    const { points } = execute(fixture);
    const restored = restoreHouseholdForecastEvidence(householdEvidenceProof(points), fixture.message.model);
    const period = restored.periods[0]!.period;
    const { state } = replayHouseholdForecastWindow(restored, period);
    const proofs = Object.values(state.d2PostedTransactions ?? {});
    expect(proofs).toHaveLength(1);
    expect(proofs[0]!.registration).toMatchObject({ kind: "consumer_debt_original", role: "original" });
    expect(proofs[0]!.transaction.legs.map(leg => [leg.type, leg.posting, leg.amount.amount.toString()])).toEqual([
      ["expense", "debit", "5.1"], ["liability", "credit", "5.1"],
    ]);
    expect(Object.values(state.obligations).map(claim => claim.outstandingAmount.amount.toString())).toEqual(["5.1"]);
    expect(state.identities.settlementIds).toHaveLength(0);
    fixture.revisePayment();
    expect(() => observeAuthoritativeSourceHistory(state, restored.replay.runContext)).not.toThrow();
    expect(() => replayHouseholdForecastWindow(restored, period)).toThrow();
  });

  it("rejects reordered same-instant HELOC postings even with recomputed archive commitments", () => {
    const fixture = installFixture(1, "compact", "cold-ordinal");
    const { points } = execute(fixture);
    const restored = restoreHouseholdForecastEvidence(householdEvidenceProof(points), fixture.message.model);
    const { state } = replayHouseholdForecastWindow(restored, restored.periods[0]!.period);
    const copy = { ...state, d2PostedTransactions: { ...state.d2PostedTransactions } };
    expect(Object.keys(createAuthoritativeState(copy).d2PostedTransactions ?? {})).toHaveLength(2);
    const archiveKey = ({ transaction, writer, registration }: D2PostedTransactionProof) => {
      const encode = (value: unknown): unknown => value instanceof Money ? ["USD-money", value.currency.code, value.amount.toString()] :
        typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)])) : value;
      return idempotencyKey("d2-shared:posted-proof", hash(canonicalSerialize(encode({ transactionId: transaction.id, writer, registration }))));
    };
    const replacements = new Map(Object.values(copy.d2PostedTransactions).map(proof => {
      const registration = proof.registration;
      if (registration.kind !== "consumer_debt_original" || registration.helocJournalOrdinal === undefined)
        throw new Error("Expected ordered HELOC archive");
      const reordered = { ...proof, registration: { ...registration, helocJournalOrdinal: 3 - registration.helocJournalOrdinal } };
      copy.d2PostedTransactions[proof.transaction.id] = reordered;
      return [archiveKey(proof), archiveKey(reordered)] as const;
    }));
    expect(replacements.size).toBe(2);
    expect([...replacements.keys()].every(key => state.identities.externalIdempotencyKeys.includes(key))).toBe(true);
    expect(() => createAuthoritativeState({ ...copy, identities: { ...state.identities,
      externalIdempotencyKeys: state.identities.externalIdempotencyKeys.map(key => replacements.get(key) ?? key),
    } })).toThrow(/precedes its canonical predecessor/);
  });

  it.each(["commit_change", "bank_missing"] as const)("rolls back in both engines when selected originals change: %s", mode => {
    for (const engine of ["optimized", "reference"] as const) {
      const { message: { model, request }, read } = installFixture(1, mode, `${mode}-${engine}`);
      const binding = request.compiler.liabilities!.consumerDebtSources![0]!;
      const end = instant("2026-03-01T00:00:00.000Z");
      const runContext = createRunContext({ runId: runId(request.runIdentity), scenarioId: scenarioId(binding.scenarioId),
        simulationStart: instant("2026-02-01T00:00:00.000Z"), simulationEnd: end, asOf: end, dataCutoff: end, baseCurrency: USD });
      const compiled = compileHouseholdKernelForRun(model, request.compiler, runContext);
      if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
      const result = engine === "optimized" ? runHouseholdKernel({ kernel: compiled.value.kernel, runContext, resultTier: "detail" })
        : runReference({ compiled: compiled.value.executable, runContext });
      expect(read.bank).toBeGreaterThanOrEqual(2);
      expect(result.periods).toHaveLength(0);
      expect(result.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining([
        expect.stringMatching(/^B1_DEBT_ORIGINAL_(CHANGED|NOT_ADMITTED)$/),
      ]));
      expect(canonicalSerialize(result.state)).toBe(canonicalSerialize(compiled.value.executable.reconciledOpeningState));
      expect(canonicalSerialize(result.primitiveState)).toBe(canonicalSerialize(compiled.value.executable.reconciledPrimitiveState));
    }
  });

  it("uses canonical prior draws and repayments across an index reset before interest-only service", () => {
    const base = workerRequest(2, true, { start: "2026-01-01", balance: "0", observeAtEnd: true });
    const reference = base.request.compiler.liabilities!.consumerDebtSources![0]!;
    const binding = { ...reference, issuer: { ...reference.issuer, publisherId: "compact-reset-issuer" },
      bank: { ...reference.bank, publisherId: "compact-reset-bank" } };
    const request = { ...base.request, compiler: { ...base.request.compiler, liabilities: {
      ...base.request.compiler.liabilities!, consumerDebtSources: [binding],
    } } };
    const start = instant("2026-01-01T00:00:00.000Z"), dueAt = instant("2026-02-01T00:00:00.000Z"), end = instant("2026-03-01T00:00:00.000Z");
    const authored = original().request;
    const source = { ...authored.line.source, householdId: binding.householdId, personId: binding.personId,
      lineId: binding.issuerAccountId, liabilityAccountId: binding.liabilityId, bankAccountId: binding.bankAccountId };
    const drawDate = civilDate("2026-01-10"), extraDate = civilDate("2026-01-20"), resetDate = civilDate("2026-01-15");
    const drawAt = instant(`${drawDate}T14:00:00.000Z`), extraAt = instant(`${extraDate}T14:00:00.000Z`);
    const close = civilDate("2030-01-01"), maturity = civilDate("2035-01-01");
    const drawWindow = { start: authored.line.openedAt, endExclusive: close };
    const draw: ConsumerHelocDrawOriginal = { version: "b1-heloc-draw-document/v1", issuerId: binding.issuerId,
      drawInstants: [{ operationId: "compact-draw", effectiveAt: drawAt }, { operationId: "compact-extra", effectiveAt: extraAt }],
      request: { ...authored.line, source, householdId: binding.householdId, ownerId: binding.legalOwnerId, borrowerId: binding.personId,
        lineId: binding.issuerAccountId, liabilityAccountId: binding.liabilityId, bankAccountId: binding.bankAccountId,
        openingPrincipal: money("0"), drawWindow, closedAt: close, maturityAt: maturity,
        phases: [{ ...drawWindow, kind: "interest_only_draw" }, { start: close, endExclusive: maturity, kind: "amortizing" }],
        interest: { ...authored.line.interest, source },
        rate: { source, indexId: "test-index", spreadPpm: 20000n, lookbackDays: 2, resetIntervalDays: 31,
          priorResetAt: civilDate("2025-12-15"), priorRatePpm: 60000n, nextResetOrdinal: 1, roundingIncrementPpm: 1000n, rounding: "half_up",
          initialCapPpm: 20000n, recurringCapPpm: 10000n, lifetimeFloorPpm: 30000n, lifetimeCeilingPpm: 120000n,
          legalMaximum: null, resets: [{ effectiveAt: resetDate, sequence: 0, source }], observations: [{
            observationId: "compact-january-index", indexId: "test-index", observedAt: civilDate("2026-01-13"), ratePpm: 60000n,
            source: { ...source, publishedAt: civilDate("2026-01-14"), asOf: civilDate("2026-01-14") },
          }] },
        events: [{ operationId: "compact-draw", authorizationId: "lender-draw", kind: "draw", effectiveAt: drawDate, sequence: 0,
          actorId: binding.personId, bankAccountId: binding.bankAccountId, authorized: true, amount: money("500"), source, funding: null },
        { operationId: "compact-extra", authorizationId: "lender-extra", kind: "principal_repayment", effectiveAt: extraDate, sequence: 0,
          actorId: binding.personId, bankAccountId: binding.bankAccountId, authorized: true, amount: money("100"), source,
          funding: { fundingId: "extra-funding", effectiveAt: extraDate, amount: money("100"), source } }] } };
    const bank = (eventId: string, authorizationId: string, eventAt: typeof start, direction: "credit" | "debit", amount: string) => ({
      householdId: binding.householdId, personId: binding.personId, accountId: binding.bankAccountId,
      accountOwnerId: binding.legalOwnerId, accountKind: "checking", authorization: { eventId, authorizationId,
        eventAt, direction, amount: money(amount) },
    } satisfies ConsumerDebtBankOriginal);
    const drawBank = bank("compact-draw", "bank-draw", drawAt, "credit", "500");
    const extraBank = bank("compact-extra", "bank-extra", extraAt, "debit", "100");
    const interestBank = bank("compact-interest", "bank-interest", dueAt, "debit", "2.01");
    const revision = (data: unknown, publishedAt: typeof start) => ({ status: "active" as const, revisionId: "1", publishedAt,
      knownAt: publishedAt, effectiveFrom: start, effectiveUntil: end, original: data });
    const january = instant("2026-01-31T20:00:00.000Z"), issuerDigest = hash(canonicalSerialize([revision(draw, january)]));
    const scope = [binding.liabilityId, binding.householdId, binding.personId, binding.legalOwnerId, binding.bankAccountId,
      binding.issuerId, binding.issuerAccountId, binding.issuer.publisherId, binding.issuer.locator];
    let commitment = hash(JSON.stringify(["b1-heloc-principal-checkpoint/v1", scope]));
    for (const [permission, external] of [[drawBank, "lender-draw"], [extraBank, "lender-extra"]] as const) {
      const { eventId, eventAt, direction, amount, authorizationId } = permission.authorization;
      commitment = hash(JSON.stringify([commitment, eventId, eventId, eventAt, direction, "USD", amount.amount.toString(),
        amount.amount.toString(), external, authorizationId, issuerDigest, hash(canonicalSerialize([revision(permission, start)])), null]));
    }
    const due: CompactConsumerHelocObligationOriginal = { version: "b1-heloc-obligation-document/v2", phase: "interest_only_draw",
      issuerId: binding.issuerId, effectiveAt: dueAt, feeNature: "none", request: { line: draw.request, checkpoint: {
        version: "b1-heloc-principal-checkpoint/v1", originalAt: authored.line.openedAt, originalPrincipal: money("0"), originalSource: source,
        closingAt: civilDate("2026-02-01"), closingPrincipal: money("400"), source, count: 2, commitment,
      } } };
    const service: ConsumerHelocPaymentOriginal = { version: "b1-heloc-payment-document/v1", issuerId: binding.issuerId, effectiveAt: dueAt,
      payment: { ...authored.payment, operationId: "compact-interest", claimId: `heloc/${binding.issuerAccountId}/2026-01-01/2026-02-01/interest`,
        actorId: binding.personId, bankAccountId: binding.bankAccountId, source, amount: money("2.01"),
        authorization: { authorizationId: "lender-interest", source }, funding: { ...authored.payment.funding!, source, amount: money("2.01") } } };
    const permissions = new Map([[drawAt, drawBank], [extraAt, extraBank], [dueAt, interestBank]]);
    let withdrawJanuary = false;
    for (const kind of ["issuer", "bank"] as const) registerConsumerDebtPublisher({ kind, publisherId: binding[kind].publisherId, read: query => {
      const jan = query.eventAt < dueAt;
      const data = kind === "bank" ? permissions.get(query.eventAt) : jan && query.issuerPurpose === undefined && !withdrawJanuary ? draw :
        query.eventAt !== dueAt ? undefined : query.issuerPurpose === "heloc_service" ? due :
          query.issuerPurpose === "heloc_payment" ? service : undefined;
      if (data === undefined || query.run.runId !== request.runIdentity || query.run.simulationStart !== start ||
          query.run.simulationEnd !== end || query.run.asOf !== end || query.run.dataCutoff !== end) return undefined;
      return { version: "b1-debt-original-inventory/v1", kind, query, checkedAt: end, completeThrough: end, completeness: "complete",
        revisions: [revision(data, kind === "bank" ? start : jan ? january : dueAt)] };
    } });
    const message = { ...base, request, fingerprint: calculationFingerprint("baseline_forecast", base.model, request) };
    const response = executeForecastWorkerRequest(message, { now: () => 0 });
    if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
    const { points } = response.result;
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({ cash: { amount: "2400" }, liabilities: { amount: "400" }, statementExpenses: { amount: "0" },
      financingCashFlow: { amount: "400" }, netWorth: { amount: "2000" } });
    expect(points[1]).toMatchObject({ cash: { amount: "2397.99" }, liabilities: { amount: "400" }, statementExpenses: { amount: "2.01" },
      netWorth: { amount: "1997.99" } });
    const replay = restoreHouseholdForecastEvidence(householdEvidenceProof(points), message.model);
    const period = replay.periods.at(-1)!.period;
    expect(replayHouseholdForecastWindow(replay, period).periods[0]!.transactions).toHaveLength(2);
    withdrawJanuary = true;
    expect(() => replayHouseholdForecastWindow(replay, period)).toThrow();
  });

  it("keeps ordinary service payloads and visits proportional while preserving legacy cumulative originals", () => {
    const samples = ([1, 12, 24] as const).map(months => {
      const fixture = installFixture(months, "compact", "measured-compact");
      const { output, points } = execute(fixture);
      const legacy = installFixture(months, "legacy");
      const basis = householdEvidenceProof(points)!;
      expect(points).toHaveLength(months);
      return { compiler: bytes(JSON.stringify(fixture.message.request.compiler)), worker: serialize(output).byteLength,
        points: serialize(points).byteLength, portable: bytes(JSON.stringify(basis)), original: fixture.originalBytes,
        issuerReads: fixture.read.issuer, bankReads: fixture.read.bank, legacyRows: legacy.offeredRows,
        prefixLookups: Math.max(0, ...output.records.map(record => record.resources?.structuralCounters?.consumerHelocPrincipalPrefixLookups ?? 0)),
        visits: Math.max(0, ...output.records.map(record => record.resources?.structuralCounters?.consumerDebtProofsValidated ?? 0)) };
    });
    expect(samples.map(sample => sample.legacyRows)).toEqual([0, 66, 276]);
    expect(Math.max(...samples.map(sample => sample.compiler)) - Math.min(...samples.map(sample => sample.compiler))).toBeLessThan(100);
    for (const field of ["worker", "points", "portable", "original", "issuerReads", "bankReads", "visits", "prefixLookups"] as const) {
      expect(samples[0]![field]).toBeLessThan(samples[1]![field]);
      expect(samples[1]![field]).toBeLessThan(samples[2]![field]);
      expect(samples[2]![field]).toBeLessThan(samples[1]![field] * 2.3);
    }
  });

  it.each([[12, 66], [24, 276]] as const)("still admits the %i-month legacy issuer history", (months, rows) => {
    const fixture = installFixture(months, "legacy", "admitted-legacy");
    const { output, points } = execute(fixture);
    expect(points).toHaveLength(months);
    expect(points.at(-1)).toMatchObject({ cash: { amount: expected[months].cash }, liabilities: { amount: expected[months].principal } });
    const visited = Math.max(0, ...output.records.map(record => record.resources?.structuralCounters?.consumerHelocLegacyPrincipalRowsValidated ?? 0));
    expect(visited).toBeGreaterThanOrEqual(rows);
    expect(visited).toBeLessThanOrEqual(2 * rows);
  });
});
