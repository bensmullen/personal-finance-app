import { expect, it } from "vitest";
import { addPersonalObject, createEmptyPersonalDraft } from "../../../../src/application/index.js";
import { compileHouseholdKernelForRun, createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { compileLiabilities } from "../../../../src/application/compiler/liabilities.js";
import { domainId, generatedOccurrenceKey } from "../../../../src/identity/index.js";
import { createAuthoritativeState } from "../../../../src/state/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, USD } from "../../../../src/values/index.js";
import { applyHouseholdExecutionOverlay, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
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

const day = civilDate;
const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const start = "2026-01-01", end = "2026-03-01";
const line = uuid(701), card = uuid(702), student = uuid(703);
const lineBank = bank(6), cardBank = bank(7), studentBank = bank(8);

it("runs compiled issuer debt alongside mixed Medicare for two canonical members", () => {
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
  const sourceRef = (family: ConsumerDebtSourceBinding["family"], id: string, owner: string, account: string): ConsumerDebtSourceBinding => ({
    version: "b1-debt-source/v1", family, liabilityId: id, householdId: household, personId: owner, legalOwnerId: owner, bankAccountId: account,
    scenarioId: context.scenarioId, issuerId: `combined-issuer-${family}`, issuerAccountId: `combined-account-${family}`,
    issuer: { publisherId: `combined-issuer-${family}`, locator: "original", revisionId: "1" },
    bank: { publisherId: `combined-bank-${family}`, locator: "permission", revisionId: "1" },
  });
  const lineRef = sourceRef("heloc", line, person(0), lineBank), cardRef = sourceRef("credit_card", card, person(0), cardBank);
  const studentRef = sourceRef("student", student, person(1), studentBank);
  installWorkerPublishers(lineRef, identity, context.simulationEnd);
  let model = addPersonalObject(createEmptyPersonalDraft(uuid(700)), "Household", household, { name: "Two member fixture",
    household_type: "couple", formation_date: "2000-01-01", members: [person(0), person(1)], filing_status: "married_joint", primary_jurisdiction: "US-NY" });
  for (const [index, id] of [person(0), person(1)].entries()) model = addPersonalObject(model, "Person", id, { first_name: `Member ${index}`,
    last_name: "Synthetic", household_id: household, date_of_birth: "1950-01-02", residence_jurisdiction: "US-NY" });
  for (const [id, owner, cash] of [[lineBank, person(0), "2000"], [cardBank, person(0), "100"], [studentBank, person(1), "1000"]] as const)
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
      funding: { kind: "requested", amount: money("20") } }, allocationPolicy: { kind: "issuer_order", order: ["interest", "fees", "principal"], source: cardSource },
    authorizedAllocation: { principal: money("0"), interest: money("20"), fees: money("0") } };
  publisher(cardRef, "issuer", query => query.issuerPurpose === "card_payment" ? query.eventAt >= at("2026-02-01") ? payment : undefined
    : query.eventAt < at("2026-02-01") ? original : undefined);
  publisher(cardRef, "bank", query => query.eventAt === serviceAt ? { householdId: household, personId: person(0), accountId: cardBank,
    accountOwnerId: person(0), accountKind: "checking", authorization: { authorizationId: "combined-bank-payment", direction: "debit",
      eventId: payment.payment.operationId, eventAt: serviceAt, amount: money("20") } } : undefined);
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
  let signature: string | undefined;
  for (const order of [participants, [...participants].reverse()]) {
    const kernel = applyHouseholdExecutionOverlay(compiled.value.kernel, { participants: order, reconciledOpeningState: state }, context);
    const detail = runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" });
    const summary = runHouseholdKernel({ kernel, runContext: context });
    const reference = runReference({ compiled: kernel.executable, runContext: context });
    expect(detail.periods, JSON.stringify(detail.diagnostics)).toHaveLength(2);
    expect([lineBank, cardBank, studentBank].map(id => detail.state.accounts[id]!.cash.amount.toString())).toEqual(["2500", "80", "0"]);
    expect([line, card, student].map(id => detail.state.liabilities[id]!.balance.amount.toString())).toEqual(["500", "1000", "0"]);
    expect(detail.state.medicareRouteMonths).toBeDefined();
    expect(detail.periods[0]!.statements.financingCashFlow.equals(money("0"))).toBe(true);
    const observed = canonicalSerialize({ state: detail.state, statements: detail.periods.map(period => period.statements) });
    if (signature !== undefined) expect(observed).toBe(signature);
    signature = observed;
    for (const result of [summary, reference]) expect(canonicalSerialize({ state: result.state, statements: result.periods.map(period => period.statements) })).toBe(observed);
    expect(detail.state.liabilities[domainId("liability", student)]!.balance.isZero()).toBe(true);
  }
});
