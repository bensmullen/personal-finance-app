import { describe, expect, it } from "vitest";
import { createAccountingTransaction } from "../../../../src/accounting/index.js";
import { compileHouseholdCashFlow } from "../../../../src/application/compiler/cashFlow.js";
import { compileHouseholdKernelForRun, createHouseholdForecastRequest, runPersonalHouseholdForecast } from "../../../../src/application/householdProjection.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { forecastTransportCounters } from "../../../../src/application/performance.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { aftertaxPremiumOriginalDigest, registerAftertaxPremiumSourcePort } from "../../../../src/simulation/d2/integration/aftertaxPremiums/index.js";
import { registerHouseholdBankOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { fsaCashInventoryDigest, registerFsaCashRunPublisher, type FsaCashInventory } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { civilDate, instant, utcMonthlyPeriods } from "../../../../src/time/index.js";
import { money, USD } from "../../../../src/values/index.js";
import type { JsonValue } from "../../../../src/model/modelVersion.js";
import { cashModel, ids, uuid } from "../fsaCash/scenario.js";
import { publishPremiumOriginal, request as premiumRequestFixture } from "../householdBankCardAftertax/scenario.js";

const cases = [{ months: 1, opening: "299.99", closing: "299.99" }, { months: 12, opening: "5000", closing: "1400" },
  { months: 24, opening: "10000", closing: "2800" }];

describe("Forward canonical health premium selection", () => {
  // Cache only completed, checked measurements. Each producer owns its source
  // registration, and either the horizon case or the bounds case can request it first.
  const engineSamples = new Map<number, Readonly<Record<string, number>>>();
  const applicationSamples = new Map<number, Readonly<Record<string, number>>>();

  function measureEngines({ months, opening, closing }: typeof cases[number]): Readonly<Record<string, number>> {
    const cached = engineSamples.get(months);
    if (cached !== undefined) return cached;
    const started = performance.now();
    const { model, request, context, payable, originalWork, sourceWork } = forwardFixture(months, opening, "engine");
    const end = context.simulationEnd;
    const compiled = compileHouseholdKernelForRun(model, request.compiler, context);
    if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
    const { kernel } = compiled.value;
    const compiledAt = performance.now();
    const detail = runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" });
    const detailAt = performance.now();
    const independent = runReference({ compiled: kernel.executable, runContext: context });
    const referenceAt = performance.now();
    for (const result of [detail, independent]) {
      expect(result.reachedThrough, JSON.stringify(result.diagnostics)).toBe(end);
      expect(result.state.accounts[ids.bank]?.cash).toEqual(money(closing));
      expect(result.state.liabilities[payable]?.balance).toEqual(money(months === 1 ? "300" : "0"));
      const claims = Object.values(result.state.obligations).filter(claim => claim.kind === "obligation" && claim.balanceEntityId === payable);
      expect(claims).toHaveLength(months);
      expect(claims.every(claim => claim.originalAmount.equals(money("300")) &&
        claim.outstandingAmount.equals(money(months === 1 ? "300" : "0")))).toBe(true);
      expect(result.periods.flatMap(period => period.transactions).filter(tx => tx.type === "expense_recognition")).toHaveLength(months);
      expect(result.periods.flatMap(period => period.transactions).filter(tx => tx.type === "expense_settlement")).toHaveLength(months === 1 ? 0 : months);
    }
    const work = sourceWork();
    console.info("Forward health premium engine measurements", JSON.stringify({ months, ...work, ...originalWork,
      timingMs: { setupAndCompile: compiledAt - started, detail: detailAt - compiledAt, reference: referenceAt - detailAt } }));
    const sample = Object.freeze(work);
    engineSamples.set(months, sample);
    return sample;
  }

  function measureApplication({ months, opening, closing }: typeof cases[number]): Readonly<Record<string, number>> {
    const cached = applicationSamples.get(months);
    if (cached !== undefined) return cached;
    const started = performance.now();
    const { model, request, originalWork, sourceWork } = forwardFixture(months, opening, "application");
    const setupAt = performance.now();
    const application = runPersonalHouseholdForecast(model, request);
    const forecastAt = performance.now();
    if (application.status === "unavailable") throw new Error(application.message);
    expect(application.points.at(-1)?.cash.amount).toBe(closing);
    const point = application.points.at(-1)!;
    const trace = point.traceRefs.find(row => row.replayArtifact !== undefined)!;
    const workerRequest = { operation: "monthly_evidence" as const, requestId: months, startIndex: months - 1,
      liabilityId: "", fingerprint: trace.traceId, points: [point], source: { model,
        basis: structuredClone(householdEvidenceProof(application.points)!),
        ...(application.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: application.diagnosticCatalogs }) } };
    const response = executeForecastWorkerRequest(workerRequest, { now: () => 0 });
    const evidenceAt = performance.now();
    if (response.outcome !== "result" || !("detail" in response)) throw new Error("Selected forward premium evidence failed");
    const monthly = response.detail;
    expect(monthly).toMatchObject({ income: "0", cashChange: months === 1 ? "0" : "-300", totalUses: months === 1 ? "0" : "300" });
    if (months !== 1) expect(monthly).toMatchObject({ health: { aftertaxPremium: "300" }, additionalFunding: "300" });
    const transport = forecastTransportCounters(application);
    const work = { ...sourceWork(),
      workerRequestBytes: Buffer.byteLength(JSON.stringify(workerRequest)), workerResponseBytes: Buffer.byteLength(JSON.stringify(response)),
      proofBytes: transport.replayProofBytes!, transportBytes: transport.portableSectionsBytesAfter! };
    console.info("Forward health premium source and transport measurements", JSON.stringify({ months, ...work,
      ...originalWork, requestBytes: Buffer.byteLength(JSON.stringify(request)), ...transport, restore: response.measurements?.restore,
      timingMs: { setup: setupAt - started, forecast: forecastAt - setupAt, evidence: evidenceAt - forecastAt } }));
    const sample = Object.freeze(work);
    applicationSamples.set(months, sample);
    return sample;
  }

  it.each(cases)("posts $months months of independently quoted due amounts in both engines", testCase => {
    measureEngines(testCase);
  });

  it.each(cases)("observes $months months of quoted premiums through application and selected evidence", testCase => {
    measureApplication(testCase);
  });

  it("bounds source and selected monthly transport growth from 12 to 24 months", () => {
    const engineWork = new Map(cases.map(testCase => [testCase.months, measureEngines(testCase)]));
    const applicationWork = new Map(cases.map(testCase => [testCase.months, measureApplication(testCase)]));
    for (const testCase of cases) {
      expect(measureEngines(testCase)).toBe(engineWork.get(testCase.months));
      expect(measureApplication(testCase)).toBe(applicationWork.get(testCase.months));
    }
    const sourceFields = ["issuerReads", "bankReads", "selectionReads", "frontierReads"];
    const transportFields = [...sourceFields, "workerRequestBytes", "workerResponseBytes", "proofBytes", "transportBytes"];
    for (const { work, fields } of [{ work: engineWork, fields: sourceFields }, { work: applicationWork, fields: transportFields }]) {
      expect([...work.keys()]).toEqual([1, 12, 24]);
      for (const [months, sample] of work) {
        expect(Object.keys(sample)).toEqual(fields);
        for (const field of fields) expect(sample[field], `${months} months: ${field}`).toBeGreaterThanOrEqual(0);
      }
      const twelve = work.get(12)!, twentyFour = work.get(24)!;
      for (const [field, baseline] of Object.entries(twelve)) {
        expect(baseline, field).toBeGreaterThan(0);
        expect(twentyFour[field]!, `${field}: ${JSON.stringify([...work])}`).toBeLessThanOrEqual(baseline * 2.5);
      }
    }
  });
});

function forwardFixture(months: number, opening: string, phase: "engine" | "application") {
  // The quote publisher issues its fixed January contract before the
  // February forecast opening. Future due amounts are conditional on
  // actual funding in the simulated journal, not historical payments.
  const start = instant("2026-02-01T00:00:00.000Z"), periods = utcMonthlyPeriods(start, months);
  const end = periods.at(-1)!.end;
  const context = createRunContext({ runId: runId(uuid(800 + months)), scenarioId: scenarioId("90000000-0000-4000-8000-000000000011"),
    asOf: start, dataCutoff: start, simulationStart: start, simulationEnd: end, baseCurrency: USD });
  const configuration = { baseCurrency: "USD", asOf: start.slice(0, 10), dataCutoff: start.slice(0, 10),
    simulationStart: start.slice(0, 10), simulationEnd: end.slice(0, 10), selectedRootScenarioId: context.scenarioId,
    cashFlowExecutionAccountId: ids.bank, sameInstantCashFlowOrder: "income_before_expense" as const,
    investmentExecutionOwnerId: ids.person, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: ids.person, liabilityExecutionProfiles: [], retirementBindings: [] };
  const baseRequest = createHouseholdForecastRequest(configuration, context.runId);
  const base = cashModel();
  const modelWithoutPolicy = { ...base, objects: { ...base.objects, Account: base.objects.Account!.map(row => ({
    ...(row as Record<string, JsonValue>), opening_date: configuration.simulationStart, opening_balance: opening,
  })) } };
  const cash = compileHouseholdCashFlow(modelWithoutPolicy, baseRequest.compiler.cashFlow!);
  if (cash.status !== "compiled") throw new Error(JSON.stringify(cash.diagnostics));
  const payable = cash.value.input.expensePayableLiabilityId;
  const raw = premiumRequestFixture().coverages[0]!;
  const coverage = { ...raw, householdId: ids.household, memberIds: [ids.person],
    start: civilDate(configuration.simulationStart), endExclusive: civilDate(configuration.simulationEnd),
    route: { kind: "aftertax_bank" as const, payerId: ids.person, sourceAccountId: ids.bank, evidence: raw.quote.source },
    eligibility: [{ memberId: ids.person, householdId: ids.household, planId: raw.planId, eligible: true, evidence: raw.quote.source }],
    quote: { ...raw.quote, gross: money("1000"), employer: money("700"), member: money("300") } };
  const catalog = { householdId: ids.household, memberIds: [ids.person], period: { start: coverage.start, endExclusive: coverage.endExclusive },
    coordination: [], coverages: [coverage] };
  const publisherId = `forward-premium-${phase}-${months}`, bank = { publisherId: `${publisherId}-bank`, sourceId: "checking" };
  const originals = periods.map((period, index) => {
    const monthly = { ...catalog, period: { start: civilDate(period.start.slice(0, 10)), endExclusive: civilDate(period.end.slice(0, 10)) } };
    const { document, ref } = publishPremiumOriginal(index, monthly, context, publisherId, bank);
    const confirmation = { ...document.confirmation, payable: { ...document.confirmation.payable, liabilityId: payable } };
    const publication = { ...document, confirmation };
    const source = { ...ref, original: { ...ref.original, digest: aftertaxPremiumOriginalDigest(publication) } };
    const withPayable = (tx: typeof document.original.recognition) => createAccountingTransaction({ ...tx,
      legs: tx.legs.map(leg => leg.type === "liability" ? { ...leg, entityId: payable } : leg) });
    return { source, document: { ...publication, original: { ...document.original,
      witness: { ...document.original.witness, original: source.original }, recognition: withPayable(document.original.recognition),
      settlement: withPayable(document.original.settlement) } } };
  });
  let issuerReads = 0, bankReads = 0, selectionReads = 0, frontierReads = 0;
  const originalsById = new Map(originals.map(row => [row.source.original.sourceId, row.document]));
  registerAftertaxPremiumSourcePort({ publisherId, readOriginal: ref => { issuerReads++; return originalsById.get(ref.sourceId); } });
  const publishedAt = instant("2026-01-01T00:00:00.000Z");
  const revision = { revisionId: "1", status: "active" as const, publishedAt, knownAt: publishedAt,
    effectiveFrom: publishedAt, effectiveUntil: instant("2030-01-01T00:00:00.000Z") };
  registerHouseholdBankOriginalProvider({ publisherId: bank.publisherId, readOriginals: query => { bankReads++; return query.sourceId === bank.sourceId ? {
    version: "household-bank-original-inventory/v1", publisherId: bank.publisherId, query, checkedAt: context.asOf,
    completeThrough: context.dataCutoff, completeness: "complete", originals: [
      { ...revision, sourceId: "account", kind: "account", bankAccountId: ids.bank, accountKind: "checking", owner: { kind: "person", id: ids.person } },
      { ...revision, sourceId: "household", kind: "household", householdId: ids.household },
      { ...revision, sourceId: "member", kind: "membership", personId: ids.person, householdId: ids.household },
      { ...revision, sourceId: "permission", kind: "permission", personId: ids.person, householdId: ids.household, bankAccountId: ids.bank, direction: "debit" },
    ],
  } : undefined; } });
  const policy = { insurance_id: uuid(900), insurance_type: "health", policy_family: "health_insurance", owner_id: ids.person,
    insured_person_id: ids.person, premium: "300", premium_frequency: "monthly", start_date: coverage.start, end_date: coverage.endExclusive,
    premium_account_id: ids.bank, provider: coverage.recipientId, policy_number: coverage.planId };
  const model = { ...modelWithoutPolicy, objects: { ...modelWithoutPolicy.objects, Insurance: [policy] } };
  const { runId: identity, scenarioId: scenario, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const selection: FsaCashInventory = { status: "complete", sourceId: `${publisherId}-selection`, revision: "1", sources: [], stateEvents: [],
    scope: { householdId: ids.household, memberIds: [ids.person], modelFingerprint: modeledPayrollKey(model),
      run: { runId: identity, scenarioId: scenario, asOf, dataCutoff, simulationStart, simulationEnd } },
    memberSelections: [{ personId: ids.person, status: "no_election" }], healthPremiums: { request: catalog,
      policies: [{ policyId: policy.insurance_id, policyFingerprint: modeledPayrollKey(policy), coverageId: coverage.id,
        premiumBasis: "member", provider: policy.provider, policyNumber: policy.policy_number }], wages: [], modeledSalaries: [],
      events: originals.map(({ source, document }) => {
        const { eventId, eventAt, personId, bankAccountId } = document.original.context;
        return { operationId: document.confirmation.proposal.operationId, source, context: { eventId, eventAt, personId, bankAccountId }, representations: [] };
      }) } };
  const digest = fsaCashInventoryDigest(selection);
  registerFsaCashRunPublisher(publisherId, { readInventory: id => { selectionReads++; return id === selection.sourceId ? selection : undefined; },
    readFrontier: id => { frontierReads++; return id === selection.sourceId ? { sourceId: id, scope: selection.scope, revision: selection.revision, status: selection.status, digest } : undefined; } });
  const request = createHouseholdForecastRequest({ ...configuration, fsaCashSource: { version: "health-cash-run-reference/v3",
    publisherId, sourceId: selection.sourceId, revision: selection.revision, digest } }, identity);
  return { model, request, context, payable,
    originalWork: { uniqueOriginals: originalsById.size, originalBytes: Buffer.byteLength(JSON.stringify(originals)) },
    sourceWork: () => ({ issuerReads, bankReads, selectionReads, frontierReads }) };
}
