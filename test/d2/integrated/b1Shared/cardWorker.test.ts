import { serialize } from "node:v8";
import { expect, it } from "vitest";
import { createSyntheticPersonalDraft } from "../../../../src/application/index.js";
import { compileHouseholdKernelForRun, restoreHouseholdForecastEvidence, runPersonalHouseholdForecast } from "../../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { inspectMonthlyMoney } from "../../../../src/application/monthlyMoney.js";
import type { JsonValue, PortableModelDocument, PortableModelObjects } from "../../../../src/model/modelVersion.js";
import type { IssuerSource } from "../../../../src/simulation/d2/debt/revolving/index.js";
import type { ConsumerDebtBankOriginal } from "../../../../src/simulation/d2/integration/b1Shared/bank.js";
import type { ConsumerCardCycleOriginal, ConsumerCardPaymentOriginal } from "../../../../src/simulation/d2/integration/b1Shared/cardOriginal.js";
import { registerConsumerDebtPublisher } from "../../../../src/simulation/d2/integration/b1Shared/originals.js";
import type { ConsumerDebtSourceBinding } from "../../../../src/simulation/d2/integration/b1Shared/references.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { civilDate, instant, utcMonthlyPeriods } from "../../../../src/time/index.js";
import { money, USD } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { packedReplayMeasurements, workerRequest } from "./workerFixture.js";

const expected = {
  1: { cash: "2000", liability: "1100" },
  12: { cash: "1890", liability: "2090" },
  24: { cash: "1770", liability: "3170" },
};

const isDocument = (value: JsonValue | undefined): value is PortableModelDocument =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function cardFixture(months: 1 | 12 | 24, latePublication = false) {
  const base = workerRequest(months, true, { start: "2026-01-01", balance: "1000", observeAtEnd: true });
  const original = base.request.compiler.liabilities!.consumerDebtSources![0]!;
  const binding: ConsumerDebtSourceBinding = { ...original, family: "credit_card", issuerId: "synthetic-card-issuer",
    issuerAccountId: "card-service-fixture", issuer: { ...original.issuer, publisherId: `card-service-issuer-${months}-${latePublication}` },
    bank: { ...original.bank, publisherId: `card-service-bank-${months}-${latePublication}` } };
  const authored = base.model.objects.Liability?.[0];
  if (!isDocument(authored)) throw new Error("Expected the authored liability object");
  const model = { ...base.model, objects: { ...base.model.objects,
    Liability: [{ ...authored, liability_type: "credit_card", rate_type: "fixed" }] } };
  const request = { ...base.request, compiler: { ...base.request.compiler,
    liabilities: { ...base.request.compiler.liabilities!, consumerDebtSources: [binding] } } };
  const start = instant("2026-01-01T00:00:00.000Z"), periods = utcMonthlyPeriods(start, months), end = periods.at(-1)!.end;
  const source: IssuerSource = { issuerId: binding.issuerId, cardAccountId: binding.issuerAccountId, personId: binding.personId,
    start: civilDate("2026-01-01"), endExclusive: civilDate("2035-01-01"), asOf: civilDate("2026-01-01"),
    ruleSnapshotId: "card-growth-issuer/v1", jurisdiction: "US-test", ruleFamily: "issuer_statement",
    sourcePublication: "Synthetic issuer-owned statement rules", projectionStatus: "verified", version: "1" };
  const cycles = new Map<string, ConsumerCardCycleOriginal>();
  const payments = new Map<string, { readonly issuer: ConsumerCardPaymentOriginal; readonly bank: ConsumerDebtBankOriginal }>();
  for (const [i, period] of periods.entries()) {
    const startDay = civilDate(period.start.slice(0, 10)), endDay = civilDate(period.end.slice(0, 10));
    const postingId = `purchase-${i}`, statementId = `card-statement-${i}`;
    const purchaseDay = civilDate(`${startDay.slice(0, 7)}-12`);
    const opening = money(String(1000 + 90 * i)), total = opening.plus(money("100"));
    cycles.set(startDay.slice(0, 7), { version: "b1-card-cycle-document/v1",
      postingInstants: [{ postingId, effectiveAt: instant(`${purchaseDay}T14:00:00.000Z`) }],
      statement: { instrumentFamily: "credit_card", householdId: binding.householdId, personId: binding.personId,
        issuerId: binding.issuerId, cardAccountId: binding.issuerAccountId, currency: USD, statementId,
        cycle: { start: startDay, endExclusive: endDay }, statementDate: endDay, dueDate: civilDate(`${endDay.slice(0, 7)}-20`),
        statementSource: source, openingPrincipal: opening, openingBasis: "principal_only_no_unpaid_charges",
        statementPrincipal: total, statementInterest: money("0"), statementFees: money("0"), statementTotal: total,
        balanceBasis: "principal_plus_itemized_charges", interestPolicy: "issuer_statement_quote",
        transactions: [{ kind: "purchase", postingId, effectiveAt: purchaseDay, sequence: 0, amount: money("100"),
          recognition: "propose_expense", source }], charges: [], minimum: { kind: "issuer_quote", amount: money("20"), source },
        postingPolicy: { convention: "posted_date_end_exclusive", completeCycleActivity: true, source } } });
    if (period.end === end) continue;
    const operationId = `card-principal-debit-${i}`, amount = money("10");
    payments.set(endDay, { issuer: { version: "b1-card-payment-document/v1", statementId,
      statementEventAt: period.start, effectiveAt: period.end, issuerAuthorizationId: `issuer-pay-${i}`,
      payment: { operationId, payerId: binding.personId, sourceAccountId: binding.bankAccountId, effectiveAt: endDay, source,
        balanceConvention: "statement_only_no_intervening_activity", funding: { kind: "requested", amount } },
      allocationPolicy: { kind: "issuer_order", order: ["interest", "fees", "principal"], source },
      authorizedAllocation: { principal: amount, interest: money("0"), fees: money("0") } },
    bank: { householdId: binding.householdId, personId: binding.personId, accountId: binding.bankAccountId,
      accountOwnerId: binding.legalOwnerId, accountKind: "checking", authorization: { authorizationId: `bank-pay-${i}`,
        eventId: operationId, eventAt: period.end, direction: "debit", amount } } });
  }
  const reads = { issuer: 0, bank: 0 };
  let withdrawn = false;
  for (const kind of ["issuer", "bank"] as const) registerConsumerDebtPublisher({ kind, publisherId: binding[kind].publisherId, read: query => {
    reads[kind]++;
    const date = query.eventAt.slice(0, 10), month = date.slice(0, 7);
    if (query.run.runId !== request.runIdentity || query.run.simulationStart !== start || query.run.simulationEnd !== end ||
        query.run.asOf !== end || query.run.dataCutoff !== end || (withdrawn && month === "2026-01")) return undefined;
    const cycle = cycles.get(month), payment = payments.get(date);
    const original = kind === "bank" ? payment?.bank : query.issuerPurpose === "card_payment" ? payment?.issuer : cycle;
    if (original === undefined) return undefined;
    const publishedAt = instant(`${kind === "issuer" && query.issuerPurpose === undefined ? cycle!.statement.statementDate : date}T00:00:00.000Z`);
    return { version: "b1-debt-original-inventory/v1", query, kind, checkedAt: end, completeThrough: end,
      completeness: "complete", revisions: [{ status: "active", revisionId: "1", publishedAt,
        knownAt: latePublication && kind === "issuer" ? instant("2026-02-01T12:00:00.000Z") : publishedAt,
        effectiveFrom: start, effectiveUntil: end, original }] };
  } });
  return { message: { ...base, model, request, fingerprint: calculationFingerprint("baseline_forecast", model, request) },
    reads, withdraw: () => { withdrawn = true; }, originalBytes: serialize([cycles, payments]).byteLength };
}

it.each([1, 12, 24] as const)("transports exact independent card purchases and minimum service across %i months", months => {
  const fixture = cardFixture(months);
  const response = executeForecastWorkerRequest(fixture.message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
  const { points } = response.result;
  expect(response.result.openingSnapshot?.authoredOpening).toEqual({ version: "b1-historical-opening/v1", effectiveAt: "2026-01-01T00:00:00.000Z" });
  expect(points).toHaveLength(months);
  const last = points.at(-1)!;
  expect(last).toMatchObject({ cash: { amount: expected[months].cash }, liabilities: { amount: expected[months].liability },
    statementExpenses: { amount: "100" }, statementIncome: { amount: "0" } });
  const basis = householdEvidenceProof(points)!;
  const workerBytes = serialize(response).byteLength;
  const portableBytes = new TextEncoder().encode(JSON.stringify(basis)).byteLength;
  const sizes = { ...packedReplayMeasurements(basis.encoded).sizes, workerBytes, portableBytes, originals: fixture.originalBytes };
  console.info("Card worker and escaped portable replay bytes", { months, ...sizes });
  expect(workerBytes, JSON.stringify(sizes)).toBeLessThan(40_000 + 14_000 * months);
  expect(portableBytes, JSON.stringify(sizes)).toBeLessThan(25_000 + 9000 * months);
  expect(fixture.originalBytes).toBeLessThan(8000 + 4500 * months);
  expect(fixture.reads.issuer).toBeLessThan(140 * months);
  expect(fixture.reads.bank).toBeLessThan(50 * months);
  const restored = restoreHouseholdForecastEvidence(structuredClone(basis), fixture.message.model);
  const tail = restored.periods.at(-1)!.period;
  const replay = replayHouseholdForecastWindow(restored, tail);
  expect(replayHouseholdForecastWindow(restored, tail).periods).toEqual(replay.periods);
  expect(Object.keys(replay.state.d2PostedTransactions ?? {})).toHaveLength(2 * months - 1);
  const purchase = replay.periods[0]!.transactions.at(-1)!;
  expect(purchase.legs.map(leg => [leg.type, leg.posting, leg.amount.amount.toString()])).toEqual([
    ["expense", "debit", "100"], ["liability", "credit", "100"],
  ]);
  if (months > 1) {
    expect(last.issuerCardMinimums?.filter(item => item.stage === "due")).toEqual([expect.objectContaining({ required: { amount: "20", currency: "USD" },
      credited: { amount: "10", currency: "USD" }, unpaid: { amount: "10", currency: "USD" },
      paymentTransactionIds: [`issuer-card-payment:card-principal-debit-${months - 2}`] })]);
    expect(inspectMonthlyMoney(last, fixture.message.model)).toMatchObject({
      cashChange: "-10", issuerCardMinimums: last.issuerCardMinimums,
    });
    expect(replay.periods[0]!.transactions[0]!.legs.map(leg => [leg.type, leg.posting, leg.amount.amount.toString()])).toEqual([
      ["liability", "debit", "10"], ["cash", "credit", "10"],
    ]);
  }
  expect(Object.values(replay.state.obligations)).toHaveLength(0);
  fixture.withdraw();
  expect(() => replayHouseholdForecastWindow(restored, tail)).toThrow();
});

it("requires the versioned opening mode, exact authored snapshot, completed horizon and selected debt scope", () => {
  const { model, request } = workerRequest(1, true, { start: "2026-01-01", balance: "1000", observeAtEnd: true });
  const binding = request.compiler.liabilities!.consumerDebtSources![0]!;
  const { openingMode: _historical, ...ordinaryCompiler } = request.compiler;
  expect(runPersonalHouseholdForecast(model, { ...request, compiler: ordinaryCompiler })).toMatchObject({
    status: "unavailable", diagnostics: [expect.objectContaining({ code: "HOUSEHOLD_AS_OF_MISMATCH" })],
  });
  expect(runPersonalHouseholdForecast(model, { ...request, dataCutoff: "2026-01-31" })).toMatchObject({
    status: "unavailable", diagnostics: [expect.objectContaining({ code: "B1_HISTORICAL_OPENING_INVALID" })],
  });
  expect(runPersonalHouseholdForecast(model, { ...request, compiler: {
    ...request.compiler, openingMode: "b1-historical-opening/v0" as NonNullable<typeof request.compiler.openingMode>,
  } })).toMatchObject({
    status: "unavailable", diagnostics: [expect.objectContaining({ code: "B1_HISTORICAL_OPENING_INVALID" })],
  });
  const compiler = { ...request.compiler, liabilities: { ...request.compiler.liabilities!, asOf: request.asOf } };
  expect(runPersonalHouseholdForecast(model, { ...request, compiler })).toMatchObject({
    status: "unavailable", diagnostics: [expect.objectContaining({ code: "B1_HISTORICAL_OPENING_INVALID" })],
  });
  const context = createRunContext({ runId: runId(request.runIdentity), scenarioId: scenarioId("149c0000-0000-4000-8000-000000000091"),
    simulationStart: instant("2026-01-01T00:00:00.000Z"), simulationEnd: instant("2026-02-01T00:00:00.000Z"),
    asOf: instant("2026-02-01T00:00:00.000Z"), dataCutoff: instant("2026-02-01T00:00:00.000Z"), baseCurrency: USD });
  expect(compileHouseholdKernelForRun(model, request.compiler, context)).toMatchObject({
    status: "invalid_model", diagnostics: [expect.objectContaining({ code: "HOUSEHOLD_RUN_CONTEXT_MISMATCH" })],
  });
  const selected = createRunContext({ ...context, scenarioId: scenarioId(binding.scenarioId) });
  expect(compileHouseholdKernelForRun(model, request.compiler, selected).status).toBe("compiled");
  expect(compileHouseholdKernelForRun(model, request.compiler, createRunContext({
    ...selected, simulationEnd: instant("2026-03-01T00:00:00.000Z"),
  }))).toMatchObject({
    status: "invalid_model", diagnostics: [expect.objectContaining({ code: "HOUSEHOLD_RUN_CONTEXT_MISMATCH" })],
  });
  const unrelatedAsset = createSyntheticPersonalDraft().objects.Asset!;
  const firstLiability = model.objects.Liability?.[0];
  if (!isDocument(firstLiability)) throw new Error("Expected the authored liability object");
  const liabilities: readonly JsonValue[] = [...model.objects.Liability!, {
    ...firstLiability, liability_id: "149c0000-0000-4000-8000-000000000094", liability_type: "credit_card",
  }];
  const objectMaps: readonly PortableModelObjects[] = [
    { ...model.objects, Asset: unrelatedAsset }, { ...model.objects, Liability: liabilities },
  ];
  for (const objects of objectMaps) {
    expect(compileHouseholdKernelForRun({ ...model, objects }, request.compiler, selected)).toMatchObject({
      status: "invalid_model", diagnostics: [expect.objectContaining({ code: "B1_HISTORICAL_SCOPE_INVALID" })],
    });
  }
  expect(runPersonalHouseholdForecast(model, { ...request,
    compiler: { ...request.compiler, cashFlow: { ...request.compiler.cashFlow!, retirementBindings: [{
      incomeId: "149c0000-0000-4000-8000-000000000092", terminationEventId: "149c0000-0000-4000-8000-000000000093",
      baselineDate: "2026-01-01",
    }] } } })).toMatchObject({
    status: "unavailable", diagnostics: [expect.objectContaining({ code: "B1_HISTORICAL_SCOPE_INVALID" })],
  });
});

it("fails closed on a historical original known only after the actual cutoff", () => {
  const { message, reads } = cardFixture(1, true);
  const response = executeForecastWorkerRequest(message, { now: () => 0 });
  expect(reads.issuer).toBeGreaterThan(0);
  expect(reads.bank).toBe(0);
  expect(response).toMatchObject({ outcome: "result", result: { status: "incomplete", points: [],
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: "B1_DEBT_ORIGINAL_NOT_ADMITTED" })]) } });
});
