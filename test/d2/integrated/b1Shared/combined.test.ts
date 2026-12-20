import { describe, expect, it } from "vitest";
import { addPersonalObject, createEmptyPersonalDraft } from "../../../../src/application/index.js";
import { compileHouseholdKernelForRun, createHouseholdForecastRequest, runPersonalHouseholdForecast } from "../../../../src/application/householdProjection.js";
import { compileLiabilities } from "../../../../src/application/compiler/liabilities.js";
import { domainId, generatedOccurrenceKey } from "../../../../src/identity/index.js";
import { applyFsaRestrictedStateEventAtomically, authoritativeFsaRestrictedPlan, createAuthoritativeState } from "../../../../src/state/index.js";
import { createAccountingTransaction, type AccountingTransaction } from "../../../../src/accounting/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, USD } from "../../../../src/values/index.js";
import { applyHouseholdExecutionOverlay, observeHouseholdForecastSources, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize, createRunContext, runId } from "../../../../src/simulation/run.js";
import { registerConsumerDebtPublisher, type ConsumerDebtPublisher } from "../../../../src/simulation/d2/integration/b1Shared/originals.js";
import type { ConsumerDebtSourceBinding } from "../../../../src/simulation/d2/integration/b1Shared/references.js";
import type { ConsumerCardCycleOriginal, ConsumerCardPaymentOriginal } from "../../../../src/simulation/d2/integration/b1Shared/cardOriginal.js";
import type { IssuerSource } from "../../../../src/simulation/d2/debt/revolving/index.js";
import { createMixedMedicareRouteParticipant, medicareRouteRunScopeVersion, prepareMedicareRouteMonthDescriptor,
  readMedicareRouteRunScope } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { bank, household, payable, person, uuid } from "../medicareBank/scenario.js";
import { cutoff, published } from "../medicareRoutes/scenario.js";
import { nativeMonthBook } from "../medicareRoutes/nativeMonthScenario.js";
import { installWorkerPublishers } from "./workerFixture.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { aftertaxPremiumOriginalDigest, registerAftertaxPremiumSourcePort } from "../../../../src/simulation/d2/integration/aftertaxPremiums/index.js";
import { registerHouseholdBankOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { publishPremiumOriginal, request as premiumRequestFixture } from "../householdBankCardAftertax/scenario.js";
import { fsaCashInventoryDigest, registerFsaCashRunPublisher, registerFsaCashSourceProvider, fsaMedicalServiceDigest,
  registerFsaMedicalServiceIssuer, type FsaCashInventory } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { fsaRestrictedOriginalDigest, registerFsaRestrictedOriginalPublisher, type FsaRestrictedOriginal } from "../../../../src/simulation/d2/integration/healthShared/originals.js";
import { fsaScopeId, type FsaReceipt, type FsaRequest } from "../../../../src/simulation/d2/health/fsa/index.js";
import { evidence as fsaEvidence, input as fsaInput, provenance as fsaProvenance, source as fsaSource } from "../fsaCash/scenario.js";

const day = civilDate;
const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const start = "2026-01-01", end = "2026-03-01";
const line = uuid(701), card = uuid(702), student = uuid(703);
const lineBank = bank(6), separateCardBank = bank(7), studentBank = bank(8);

function combinedMedicareFixture() {
  const identity = runId(uuid(7010));
  const book = nativeMonthBook({ publishRunScopes: true, commonRunId: identity });
  const authored = ["2026-01", "2026-02"].map(month => book.author(month));
  const context = createRunContext({ runId: identity, scenarioId: authored[0]!.input.scenarioId, baseCurrency: USD,
    simulationStart: at(start), simulationEnd: at(end), asOf: cutoff, dataCutoff: cutoff });
  const { baseCurrency: _currency, versions: _versions, ...run } = context;
  book.install();
  const months = authored.map(month => prepareMedicareRouteMonthDescriptor(month.input).descriptor);
  book.publishScope(identity, [{ version: medicareRouteRunScopeVersion, sourceId: "b1:combined:medicare", revisionId: "v1",
    issuer: "synthetic-route-run-publisher", status: "active", publishedAt: published, knownAt: published,
    selection: { ...run, householdId: household, baseCurrency: "USD", months: months.map(({ monthKey, digest }) => ({ monthKey, descriptorDigest: digest })) } }]);
  const medicare = createMixedMedicareRouteParticipant({ scope: readMedicareRouteRunScope(context).reference!, descriptors: months });
  return { context, medicare };
}

let medicareFixture: ReturnType<typeof combinedMedicareFixture> | undefined;
for (const mode of ["separate", "shared_dependency", "shared_contention", "later_draw"] as const) describe(mode, () => {
  let fixture: ReturnType<typeof combinedCase> | undefined;
  const setup = () => {
    const { context, medicare } = medicareFixture ??= combinedMedicareFixture();
    return fixture ??= combinedCase(mode, context, medicare);
  };
  let forward: ReturnType<ReturnType<typeof combinedCase>["detail"]> | undefined;
  const baseline = () => forward ??= setup().detail(false);
  const signature = (result: ReturnType<ReturnType<typeof combinedCase>["detail" | "summary" | "reference"]>) =>
    canonicalSerialize({ state: result.state, statements: result.periods.map(period => period.statements) });
  it("posts exact household balances and preserves the committed prefix", () => setup().assertDetail(baseline()));
  it("preserves detail postings in reverse participant order", () => {
    const detail = setup().detail(true);
    setup().assertDetail(detail);
    expect(signature(detail)).toBe(signature(baseline()));
  });
  for (const reverse of [false, true]) {
    it(`matches optimized summary in ${reverse ? "reverse" : "forward"} participant order`, () => {
      expect(signature(setup().summary(reverse))).toBe(signature(baseline()));
    });
    it(`matches independent reference in ${reverse ? "reverse" : "forward"} participant order`, () => {
      expect(signature(setup().reference(reverse))).toBe(signature(baseline()));
    });
  }
  if (mode === "separate") for (const id of ["b1_card_original", "tax"])
    it(`rejects a forged ${id} participant`, () => setup().assertForged(id));
  if (mode === "separate") it("executes selected health and restricted medical cash alongside actual B1 and C2 originals", () => setup().assertSelectedHealth());
  if (mode === "separate") it("rejects every selected health reference in historical B1 mode", () => setup().assertHistoricalHealthRefused());
});

function combinedCase(mode: "separate" | "shared_dependency" | "shared_contention" | "later_draw",
  context: ReturnType<typeof createRunContext>, medicare: ReturnType<typeof createMixedMedicareRouteParticipant>) {
  const shared = mode !== "separate";
  const cardBank = shared ? lineBank : separateCardBank;
  const { runId: identity, baseCurrency: _currency, versions: _versions, ...rest } = context;
  const run = { ...rest, runId: identity };
  const sourceRef = (family: ConsumerDebtSourceBinding["family"], id: string, owner: string, account: string): ConsumerDebtSourceBinding => ({
    version: "b1-debt-source/v1", family, liabilityId: id, householdId: household, personId: owner, legalOwnerId: owner, bankAccountId: account,
    scenarioId: context.scenarioId, issuerId: `combined-issuer-${family}`, issuerAccountId: `combined-account-${family}`,
    issuer: { publisherId: `combined-issuer-${family}:${mode}`, locator: "original", revisionId: "1" },
    bank: { publisherId: `combined-bank-${family}:${mode}`, locator: "permission", revisionId: "1" },
  });
  const lineRef = sourceRef("heloc", line, person(0), lineBank), cardRef = sourceRef("credit_card", card, person(0), cardBank);
  const studentRef = sourceRef("student", student, person(1), studentBank);
  installWorkerPublishers(lineRef, identity, context.simulationEnd,
    shared ? { drawDay: mode === "later_draw" ? "12" : "11", time: "00:00:00.000Z" } : false);
  let model = addPersonalObject(createEmptyPersonalDraft(uuid(700)), "Household", household, { name: "Two member fixture",
    household_type: "couple", formation_date: "2000-01-01", members: [person(0), person(1)], filing_status: "married_joint", primary_jurisdiction: "US-NY" });
  for (const [index, id] of [person(0), person(1)].entries()) model = addPersonalObject(model, "Person", id, { first_name: `Member ${index}`,
    last_name: "Synthetic", household_id: household, date_of_birth: "1950-01-02", residence_jurisdiction: "US-NY" });
  for (const [id, owner, cash] of [[lineBank, person(0), shared ? "0" : "2000"],
    ...(shared ? [] : [[separateCardBank, person(0), "100"]] as const), [studentBank, person(1), "1000"]] as const)
    model = addPersonalObject(model, "Account", id, { name: `Debt funding ${id}`, account_type: "checking", owner_id: owner, opening_date: start, opening_balance: cash });
  for (const [binding, opening] of [[lineRef, "0"], [cardRef, "1000"], [studentRef, "1000"]] as const)
    model = addPersonalObject(model, "Liability", binding.liabilityId, { name: binding.family, liability_type: binding.family,
      owner_id: binding.legalOwnerId, principal: opening, current_balance: opening, interest_rate: "0", rate_type: "fixed",
      payment_frequency: "monthly", origination_date: start });
  model = addPersonalObject(model, "Scenario", context.scenarioId, { name: "Combined observation", start_date: start, end_date: end,
    timestep: "monthly", enabled: true, stochastic: false, simulation_count: 1, assumption_ids: [], event_ids: [] });
  const configuration = { baseCurrency: "USD", asOf: start, dataCutoff: start, simulationStart: start, simulationEnd: end,
    sameInstantCashFlowOrder: "income_before_expense" as const, investmentExecutionOwnerId: person(0), investmentTransferInstructions: [],
    investmentPurchaseInstructions: [], liabilityExecutionOwnerId: person(0), liabilityExecutionProfiles: [{ liabilityId: student,
      kind: "vs4_fixed_monthly_fully_amortizing" as const, paymentAnchor: "2026-01-20", totalPayments: 2, fundingAccountId: studentBank,
      settlementPriority: 0, openingContractStatus: "current" as const }], retirementBindings: [], selectedRootScenarioId: context.scenarioId,
    consumerDebtSources: [lineRef, studentRef, cardRef] };
  const request = createHouseholdForecastRequest(configuration, identity);
  function assertHistoricalHealthRefused() {
    for (const version of ["fsa-cash-run-reference/v1", "fsa-cash-run-reference/v2", "health-cash-run-reference/v3"] as const) {
      const historical = createHouseholdForecastRequest({ ...configuration, openingMode: "b1-historical-opening/v1",
        asOf: end, dataCutoff: end, fsaCashSource: { version, publisherId: "missing-health-inventory",
          sourceId: "selection", revision: "1", digest: `sha256:${"0".repeat(64)}` } }, identity);
      const boundary = { ...context, asOf: at(end), dataCutoff: at(end) };
      for (const result of [compileHouseholdKernelForRun(model, historical.compiler, boundary), runPersonalHouseholdForecast(model, historical)]) {
        expect(result.status).toMatch(/^(invalid_model|unavailable)$/);
        expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "B1_HISTORICAL_SCOPE_INVALID" })]));
      }
    }
  }
  const compiler = { liabilities: request.compiler.liabilities! };
  const preview = compileLiabilities(model, compiler.liabilities);
  if (preview.status !== "compiled") throw new Error(JSON.stringify(preview.diagnostics));
  const loan = preview.value.input.loans[0]!;
  const revision = { status: "active" as const, revisionId: "1", publishedAt: published, knownAt: published,
    effectiveFrom: run.simulationStart, effectiveUntil: run.simulationEnd };
  const installmentDates = [at("2026-01-20"), at("2026-02-20")];
  const publisher = (binding: ConsumerDebtSourceBinding, kind: ConsumerDebtPublisher["kind"], get: (query: Parameters<ConsumerDebtPublisher["read"]>[0]) => unknown) => {
    registerConsumerDebtPublisher({ kind, publisherId: binding[kind].publisherId, read: query => {
      const original = get(query);
      if (original === undefined) return undefined;
      return { version: "b1-debt-original-inventory/v1", kind, query, checkedAt: run.asOf, completeThrough: run.dataCutoff,
        completeness: "complete", revisions: [{ ...revision, original }] };
    } });
  };
  publisher(studentRef, "issuer", query => !installmentDates.includes(query.eventAt) ? undefined : ({ contractHistory: [{ ...revision, original: {
    reference: { version: "fixed-loan-original-reference/v2", publisherId: studentRef.issuer.publisherId, lenderId: studentRef.issuerId,
      lenderAccountId: studentRef.issuerAccountId, contractSourceId: studentRef.issuer.locator, binding: studentRef, run },
    householdId: household, borrowerId: person(1), legalOwnerId: person(1), loanId: loan.id, principalLiabilityId: student,
    interestPayableLiabilityId: loan.interestPayableLiabilityId, debtFamily: "student", originalPrincipal: money("1000"),
    annualRate: loan.annualRate, totalPayments: 2, paymentSchedule: loan.paymentSchedule,
  } }], paymentHistory: [{ ...revision, original: { sourceId: `student:${query.eventAt}`, contractSourceId: studentRef.issuer.locator,
    eventAt: query.eventAt, taxYear: 2026, contractualPayment: money("500"), currentInterest: money("0"), interestDue: money("0"), principalDue: money("500"),
    bank: { publisherId: studentRef.bank.publisherId, sourceId: studentRef.bank.locator, accountId: studentBank } } }] }));
  publisher(studentRef, "bank", query => {
    if (!installmentDates.includes(query.eventAt)) return undefined;
    const key = generatedOccurrenceKey({ scenarioId: run.scenarioId, primitiveInstanceId: loan.primitiveIds.schedule,
      scheduledAt: query.eventAt, semanticEffectType: "liability-payment", economicTargetId: loan.principalLiabilityId });
    return { householdId: household, personId: person(1), accountId: studentBank, accountOwnerId: person(1), accountKind: "checking",
      authorization: { eventId: `liability-required:${loan.id}:${key}`, eventAt: query.eventAt, direction: "debit", amount: money("500"), authorizationId: key } };
  });
  const cardSource: IssuerSource = { issuerId: cardRef.issuerId, personId: person(0), cardAccountId: cardRef.issuerAccountId, jurisdiction: "US-test",
    ruleFamily: "issuer-statement", sourcePublication: "Independently authored fixture", version: "1", projectionStatus: "verified",
    start: day(start), endExclusive: day(end), ruleSnapshotId: "combined:card-statement", asOf: day(start) };
  const cycle = { start: day(start), endExclusive: day("2026-02-01") };
  const chargeAt = at("2026-01-30"), serviceAt = at("2026-02-11");
  const debitAmount = money(shared ? "600" : "20");
  const original: ConsumerCardCycleOriginal = { version: "b1-card-cycle-document/v1", postingInstants: [{ postingId: "charge", effectiveAt: chargeAt }],
    statement: { statementId: "combined-card-month", instrumentFamily: "credit_card", cycle, statementDate: day("2026-02-01"), dueDate: day("2026-02-20"),
      householdId: household, personId: person(0), issuerId: cardRef.issuerId, cardAccountId: cardRef.issuerAccountId, currency: USD, statementSource: cardSource,
      openingPrincipal: money("1000"), openingBasis: "principal_only_no_unpaid_charges", statementPrincipal: money("1000"), statementInterest: money("20"),
      statementFees: money("0"), statementTotal: money("1020"), balanceBasis: "principal_plus_itemized_charges", interestPolicy: "issuer_statement_quote",
      charges: [{ kind: "interest", postingId: "charge", effectiveAt: day("2026-01-30"), amount: money("20"), source: cardSource, sequence: 0, recognition: "propose_expense" }],
      minimum: { kind: "issuer_quote", amount: money("20"), source: cardSource },
      postingPolicy: { convention: "posted_date_end_exclusive", completeCycleActivity: true, source: cardSource }, transactions: [] } };
  const payment: ConsumerCardPaymentOriginal = { version: "b1-card-payment-document/v1", statementEventAt: chargeAt, statementId: original.statement.statementId,
    effectiveAt: serviceAt, issuerAuthorizationId: "combined-issuer-payment", payment: { operationId: "combined-card-service", payerId: person(0),
      sourceAccountId: cardBank, effectiveAt: day("2026-02-11"), source: cardSource, balanceConvention: "statement_only_no_intervening_activity",
      funding: { kind: "requested", amount: debitAmount } }, allocationPolicy: { kind: "issuer_order", order: ["interest", "fees", "principal"], source: cardSource },
    authorizedAllocation: { principal: money(shared ? "580" : "0"), interest: money("20"), fees: money("0") } };
  publisher(cardRef, "issuer", query => query.issuerPurpose === "card_payment" ? query.eventAt >= at("2026-02-01") ? payment : undefined
    : query.eventAt < at("2026-02-01") ? original : undefined);
  publisher(cardRef, "bank", query => query.eventAt === serviceAt ? { householdId: household, personId: person(0), accountId: cardBank,
    accountOwnerId: person(0), accountKind: "checking", authorization: { authorizationId: "combined-bank-payment", direction: "debit",
      eventId: payment.payment.operationId, eventAt: serviceAt, amount: debitAmount,
      ...(mode === "shared_dependency" ? { dependsOn: ["worker-draw-500:2026-02"] } : {}) } } : undefined);
  const compiled = compileHouseholdKernelForRun(model, compiler, context);
  if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
  const opening = compiled.value.executable.reconciledOpeningState;
  const accounts = Object.fromEntries([0, 1, 4, 5].map(index => [bank(index), { id: bank(index), kind: "checking" as const,
    ownerId: household, cash: money("1000") }]));
  const liabilities = Object.fromEntries((["part_a", "part_b", "part_d"] as const).flatMap(part => [0, 1].map(n => {
    const id = payable(part, n);
    return [id, { id, balance: money("0") }] as const;
  })));
  const state = createAuthoritativeState({ accounts: { ...accounts, ...opening.accounts }, liabilities: { ...liabilities, ...opening.liabilities } });
  const participants = [...compiled.value.executable.participants ?? [], medicare];
  const kernel = (reverse: boolean) => applyHouseholdExecutionOverlay(compiled.value.kernel,
    { participants: reverse ? [...participants].reverse() : participants, reconciledOpeningState: state }, context);
  const runDetail = (reverse: boolean) => runHouseholdKernel({ kernel: kernel(reverse), runContext: context, resultTier: "detail" });
  function assertDetail(detail: ReturnType<typeof runDetail>) {
    const contention = mode === "shared_contention";
    expect(detail.periods, JSON.stringify(detail.diagnostics)).toHaveLength(contention ? 1 : 2);
    const expected = {
      separate: { cash: ["2500", "80", "0"], debt: ["500", "1000", "0"] },
      shared_dependency: { cash: ["400", "400", "0"], debt: ["1000", "420", "0"] },
      shared_contention: { cash: ["500", "500", "500"], debt: ["500", "1020", "500"] },
      later_draw: { cash: ["1000", "1000", "0"], debt: ["1000", "1020", "0"] },
    }[mode];
    expect([lineBank, cardBank, studentBank].map(id => detail.state.accounts[id]!.cash.amount.toString())).toEqual(expected.cash);
    expect([line, card, student].map(id => detail.state.liabilities[id]!.balance.amount.toString())).toEqual(expected.debt);
    expect(detail.state.medicareRouteMonths).toBeDefined();
    expect(detail.periods[0]!.statements.financingCashFlow.equals(money("0"))).toBe(true);
    expect(detail.state.liabilities[domainId("liability", student)]!.balance.isZero()).toBe(!contention);
    if (contention) expect(detail.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "HOUSEHOLD_CONTENTION_UNRESOLVED" }),
    ]));
  }
  function assertSelectedHealth() {
    const payer = person(0), other = person(1), members = [payer, other].sort();
    const cashCompiler = { ...compiler, cashFlow: { baseCurrency: "USD", simulationStart: start, simulationEnd: end, months: 2,
      executionAccountId: lineBank, sameInstantCashFlowOrder: "income_before_expense" as const } };
    const cashBase = compileHouseholdKernelForRun(model, cashCompiler, context);
    if (cashBase.status !== "compiled") throw new Error(JSON.stringify(cashBase.diagnostics));
    const premiumPayable = cashBase.value.kernel.cash!.input.expensePayableLiabilityId;
    const rawCoverage = premiumRequestFixture().coverages[0]!;
    const coverage = { ...rawCoverage, householdId: household, memberIds: members, start: day(start), endExclusive: day("2026-02-01"),
      route: { kind: "aftertax_bank" as const, payerId: payer, sourceAccountId: lineBank, evidence: rawCoverage.quote.source },
      eligibility: members.map(memberId => ({ memberId, householdId: household, planId: rawCoverage.planId, eligible: true, evidence: rawCoverage.quote.source })),
      quote: { ...rawCoverage.quote, gross: money("1000"), employer: money("700"), member: money("300"),
        schedule: { ...rawCoverage.quote.schedule, anchor: day("2026-01-20") } } };
    const premiumRequest = { householdId: household, memberIds: members, period: { start: day(start), endExclusive: day("2026-02-01") },
      coverages: [coverage], coordination: [] };
    const premiumBank = { publisherId: "combined-health-bank", sourceId: "checking" };
    const publishedPremium = publishPremiumOriginal(0, premiumRequest, context, "combined-health-premium", premiumBank);
    const confirmation = { ...publishedPremium.document.confirmation, payable: { ...publishedPremium.document.confirmation.payable, liabilityId: premiumPayable } };
    const premiumPublication = { ...publishedPremium.document, confirmation, publishedAt: cutoff, knownAt: cutoff };
    const premiumRef = { ...publishedPremium.ref, original: { ...publishedPremium.ref.original, digest: aftertaxPremiumOriginalDigest(premiumPublication) } };
    const withPayable = (tx: AccountingTransaction) => createAccountingTransaction({ ...tx,
      legs: tx.legs.map(leg => leg.type === "liability" ? { ...leg, entityId: premiumPayable } : leg) });
    const premiumOriginal = { ...premiumPublication, original: { ...premiumPublication.original,
      witness: { ...premiumPublication.original.witness, original: premiumRef.original },
      recognition: withPayable(premiumPublication.original.recognition), settlement: withPayable(premiumPublication.original.settlement) } };
    let premiumAvailable = true;
    registerAftertaxPremiumSourcePort({ publisherId: premiumRef.original.publisherId, readOriginal: ref =>
      premiumAvailable && ref.sourceId === premiumRef.original.sourceId ? premiumOriginal : undefined });
    registerHouseholdBankOriginalProvider({ publisherId: premiumBank.publisherId, readOriginals: query => {
      if (query.sourceId !== premiumBank.sourceId || query.context.personId !== payer || query.context.bankAccountId !== lineBank) return undefined;
      return { version: "household-bank-original-inventory/v1", publisherId: premiumBank.publisherId, query,
        checkedAt: query.context.asOf, completeThrough: query.context.dataCutoff, completeness: "complete", originals: [
          { ...revision, kind: "account", sourceId: "account", bankAccountId: lineBank, accountKind: "checking", owner: { kind: "person", id: payer } },
          { ...revision, kind: "household", sourceId: "household", householdId: household },
          { ...revision, kind: "membership", sourceId: "member", householdId: household, personId: payer },
          { ...revision, kind: "permission", sourceId: "debit", householdId: household, personId: payer, bankAccountId: lineBank, direction: "debit" },
        ] };
    } });
    const policy = { insurance_id: uuid(7080), insurance_type: "health", policy_family: "health_insurance", owner_id: payer,
      insured_person_id: payer, premium: "300", premium_frequency: "monthly", start_date: coverage.start, end_date: coverage.endExclusive,
      premium_account_id: lineBank, provider: coverage.recipientId, policy_number: coverage.planId };
    const healthModel = { ...model, objects: { ...model.objects, Insurance: [policy] } };

    // Medical originals must actually be known by the mixed run's January 1
    // cutoff. The independently elected noncalendar plan opened in December.
    const medical = fsaSource("combined-health", "150", start, start);
    const scope = { householdId: household, personId: payer, employerId: medical.original.employerId,
      planId: medical.original.planId, planYearId: "2025-12" };
    const span = { start: day("2025-12-01"), endExclusive: day("2026-12-01") };
    const subject = fsaScopeId(scope);
    const plan = { ...medical.request.plan, ...scope, period: span, coverage: span, annualElection: money("1000"),
      planEvidence: fsaEvidence("health_fsa_plan", subject), law: { ...medical.request.plan.law!, planYearId: scope.planYearId,
        evidence: fsaEvidence("health_fsa_law", scope.planYearId) }, members: [{ memberId: payer, coverage: span,
        evidence: fsaEvidence("health_fsa_member", [subject, payer].map(encodeURIComponent).join("/")) }] };
    const receipt = medical.request.receipts[0]!;
    if (receipt.payment.status !== "paid" || receipt.reimbursement?.status !== "settled" || !receipt.decision || !receipt.destination)
      throw new Error("Expected paid medical original");
    const claim: FsaReceipt = { ...receipt, ...scope, memberId: payer, incurredAmount: money("150"),
      payment: { ...receipt.payment, amount: money("150") }, destination: { ...receipt.destination, accountId: lineBank,
        ownerId: payer, householdId: household, evidence: fsaEvidence("health_fsa_destination", lineBank) },
      decision: { ...receipt.decision, eligibleAmount: money("150") }, reimbursement: { ...receipt.reimbursement,
        allocations: [{ planYearId: scope.planYearId, amount: money("150") }] } };
    const medicalRequest: FsaRequest = { ...medical.request, plan, receipts: [claim], historyEvidence: fsaEvidence("health_fsa_complete_history", subject) };
    const openingAt = at("2025-12-01"), eventAt = context.simulationStart;
    const open: FsaRestrictedOriginal = { kind: "open", eventId: "combined-health-opening", revisionId: "1", status: "active",
      effectiveAt: openingAt, publishedAt: openingAt, knownAt: openingAt, request: { ...medicalRequest, receipts: [], evaluatedAt: span.start, historyThrough: span.start } };
    const reimburse: FsaRestrictedOriginal = { kind: "reimbursement", eventId: "combined-health-reimbursement", revisionId: "1", status: "active",
      effectiveAt: eventAt, publishedAt: eventAt, knownAt: eventAt, request: medicalRequest, medicalProofId: medical.original.proofId,
      medicalReceiptId: medical.original.medicalReceiptId, expensePaymentId: medical.original.expensePaymentId,
      receiptId: `fsa-cash:${encodeURIComponent(medical.sourceId)}:receipt` };
    const restrictedPublisher = "combined-health-restricted";
    const documents = new Map([open, reimburse].map(doc => [doc.eventId, doc] as const));
    registerFsaRestrictedOriginalPublisher({ publisherId: restrictedPublisher, readActive: query => {
      const original = documents.get(query.eventId);
      return original && { original, completeThrough: query.context.dataCutoff };
    } });
    const reference = (doc: FsaRestrictedOriginal) => ({ version: "fsa-restricted-original/v1" as const, publisherId: restrictedPublisher,
      scope, eventId: doc.eventId, digest: fsaRestrictedOriginalDigest(doc) });
    const invoice = { kind: "rendered_medical_service" as const, issuerId: medical.original.payeeId, invoiceId: "combined-medical-service", revision: "1",
      memberId: payer, payeeId: medical.original.payeeId, receiptId: medical.original.medicalReceiptId, paymentId: medical.original.expensePaymentId,
      incurredAt: eventAt, publishedAt: eventAt, knownAt: eventAt, amount: money("150") };
    registerFsaMedicalServiceIssuer(invoice.issuerId, id => id === invoice.invoiceId ? invoice : undefined);
    const actualMedical = { ...medical, request: medicalRequest, provenance: fsaProvenance(medicalRequest), original: { ...medical.original,
      ...scope, bankAccountId: lineBank, memberId: payer, amount: money("150"), bankCashBefore: money("2000"),
      incurredAt: eventAt, paidAt: eventAt, publishedAt: eventAt, knownAt: eventAt,
      executionOrder: { sequenceId: "combined-medical-bank", position: 0 },
      medicalService: { issuerId: invoice.issuerId, invoiceId: invoice.invoiceId, revision: invoice.revision, digest: fsaMedicalServiceDigest(invoice) } },
      deposit: { ...medical.deposit, bankAccountId: lineBank, ownerId: payer, householdId: household, bankCashBefore: money("1850"),
        settledAt: eventAt, publishedAt: eventAt, knownAt: eventAt, executionOrder: { sequenceId: "combined-medical-bank", position: 1 } },
      restricted: { reference: reference(reimburse), context: { runId: identity, asOf: cutoff, dataCutoff: cutoff, eventAt } } };
    registerFsaCashSourceProvider({ lookup: id => id === actualMedical.sourceId ? actualMedical : undefined });
    const { eventId, eventAt: dueAt, personId, bankAccountId } = premiumOriginal.original.context;
    const inventory: FsaCashInventory = { sourceId: "combined-selected-health", revision: "1", status: "complete", scope: {
      run, householdId: household, memberIds: members, modelFingerprint: modeledPayrollKey(healthModel) }, sources: fsaInput(actualMedical).sources,
      stateEvents: [{ at: openingAt, reference: reference(open) }], memberSelections: [{ personId: payer, status: "elected", plans: [scope] },
        { personId: other, status: "no_election" }], healthPremiums: { request: { ...premiumRequest, period: { start: day(start), endExclusive: day(end) } },
        policies: [{ policyId: policy.insurance_id, policyFingerprint: modeledPayrollKey(policy), coverageId: coverage.id,
          premiumBasis: "member", provider: policy.provider, policyNumber: policy.policy_number }], wages: [], modeledSalaries: [],
        events: [{ operationId: confirmation.proposal.operationId, source: premiumRef, context: { eventId, eventAt: dueAt, personId, bankAccountId }, representations: [] }] } };
    let available = true;
    const sourcePublisher = "combined-health-selection";
    registerFsaCashRunPublisher(sourcePublisher, { readInventory: () => available ? inventory : undefined, readFrontier: () => available ? {
      sourceId: inventory.sourceId, revision: inventory.revision, status: inventory.status, scope: inventory.scope, digest: fsaCashInventoryDigest(inventory),
    } : undefined });
    const selected = compileHouseholdKernelForRun(healthModel, { ...cashCompiler, fsaCashSource: { version: "health-cash-run-reference/v3",
      publisherId: sourcePublisher, sourceId: inventory.sourceId, revision: inventory.revision, digest: fsaCashInventoryDigest(inventory) } }, context);
    if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
    const selectedOpening = selected.value.executable.reconciledOpeningState;
    const rooted = createAuthoritativeState({ ...selectedOpening, accounts: { ...accounts, ...selectedOpening.accounts },
      liabilities: { ...liabilities, ...selectedOpening.liabilities } });
    applyFsaRestrictedStateEventAtomically(rooted, reference(open), { runId: identity, asOf: cutoff, dataCutoff: cutoff, eventAt: openingAt });
    const healthParticipants = [...selected.value.executable.participants ?? [], medicare];
    const healthKernel = applyHouseholdExecutionOverlay(selected.value.kernel, { reconciledOpeningState: rooted, participants: healthParticipants }, context);
    const detail = runHouseholdKernel({ kernel: healthKernel, runContext: context, resultTier: "detail" });
    const summary = runHouseholdKernel({ kernel: healthKernel, runContext: context });
    const independent = runReference({ compiled: healthKernel.executable, runContext: context });
    for (const result of [detail, summary, independent]) {
      expect(result.reachedThrough, JSON.stringify(result.diagnostics)).toBe(context.simulationEnd);
      expect(result.state.accounts[lineBank]!.cash).toEqual(money("2200"));
      expect(result.state.liabilities[card]!.balance).toEqual(money("1000"));
      expect(result.state.liabilities[student]!.balance).toEqual(money("0"));
      expect(result.state.liabilities[premiumPayable]!.balance).toEqual(money("0"));
      expect(authoritativeFsaRestrictedPlan(result.state, scope)?.balance.currentRemaining).toEqual(money("850"));
      expect(result.state.medicareRouteMonths).toBeDefined();
      expect(canonicalSerialize(result.state)).toBe(canonicalSerialize(detail.state));
    }
    expect(() => observeHouseholdForecastSources(summary)).not.toThrow();
    premiumAvailable = false;
    expect(() => observeHouseholdForecastSources(summary)).toThrow();
    premiumAvailable = true;
    available = false;
    expect(() => observeHouseholdForecastSources(summary)).toThrow();
  }
  return { detail: runDetail, assertDetail,
    assertSelectedHealth, assertHistoricalHealthRefused,
    summary: (reverse: boolean) => runHouseholdKernel({ kernel: kernel(reverse), runContext: context }),
    reference: (reverse: boolean) => runReference({ compiled: kernel(reverse).executable, runContext: context }),
    assertForged(id: string) {
      expect(participants.some(participant => participant.id === id)).toBe(true);
      const forged = participants.map(participant => participant.id === id ? { ...participant } : participant);
      expect(() => runHouseholdKernel({ kernel: applyHouseholdExecutionOverlay(compiled.value.kernel,
        { participants: forged, reconciledOpeningState: state }, context), runContext: context, resultTier: "detail" }))
        .toThrow(/independently owned canonical participants/);
    },
  };
}
