import { accountingTransactionId, createAccountingLeg, createAccountingTransaction } from "../../../../src/accounting/index.js";
import { domainId, generatedOccurrenceKey } from "../../../../src/identity/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../src/lineage/index.js";
import { createAuthoritativeState } from "../../../../src/state/index.js";
import { attachAftertaxPremiums, registerAftertaxPremiumSourcePort,
  type AftertaxPremiumOriginal } from "../../../../src/simulation/d2/integration/aftertaxPremiums/index.js";
import type { PremiumRequest } from "../../../../src/simulation/d2/health/premiums/index.js";
import { registerHouseholdPayrollHealthProvider, type HouseholdPayrollHealthOriginal } from "../../../../src/simulation/d2/health/premiums/payrollBinding/index.js";
import { householdWageOriginalDigest, registerHouseholdWageOriginalProvider,
  type HouseholdWageOriginal } from "../../../../src/simulation/d2/integration/householdWages/index.js";
import { registerHouseholdBankOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { compileHouseholdKernel, applyHouseholdExecutionOverlay } from "../../../../src/simulation/householdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { taxBalanceIds } from "../../../../src/simulation/tax/participant.js";
import type { RecurringIncomeStream, VerticalSlice2Input } from "../../../../src/simulation/verticalSlice2.js";
import { civilDate, instant, type Instant } from "../../../../src/time/index.js";
import { money, Quantity, Rate, rateConvention, Unit, USD } from "../../../../src/values/index.js";
import { coverage, payroll } from "../../health/premiums/payrollBinding/fixtures.js";
import { bank, context, ids, installBank, revision, sameObservation, seenAt } from "../jointHousehold/s8Five/bank.js";
import { observe, testId } from "../jointHousehold/s8Five/sourceMeter.js";
import { publishPremiumOriginal, request } from "./scenario.js";

const wagePublisher = "c1-employer-wage";
const healthPublisher = "c1-employer-section125";
const premiumPublisher = "c1-independent-insurer";
const bobWageBank = { publisherId: "c1-independent-bank", sourceId: "bob-wage" };
const wages = new Map<string, HouseholdWageOriginal>();
const health = new Map<string, HouseholdPayrollHealthOriginal>();
const premiums = new Map<string, AftertaxPremiumOriginal>();
export const faults: { premium?: string; changedPremium?: string; wage?: string; health?: string;
  onPremiumRead?: (sourceId: string, eventAt: Instant) => void } = {};

export function installRecurringSources(): void {
  installBank();
  registerHouseholdBankOriginalProvider({ publisherId: bobWageBank.publisherId, readOriginals(query) {
    const event = query.context;
    if (query.sourceId !== bobWageBank.sourceId || !sameObservation(event) || event.personId !== ids.bob ||
        event.householdId !== ids.household || event.bankAccountId !== ids.bank || event.direction !== "credit") return undefined;
    const publication = { ...revision, revisionId: "1" };
    return observe("wageBank", { version: "household-bank-original-inventory/v1", publisherId: bobWageBank.publisherId, query,
      checkedAt: seenAt, completeThrough: seenAt, completeness: "complete", originals: [
        { ...publication, kind: "account", sourceId: "deed", bankAccountId: ids.bank, accountKind: "checking",
          owner: { kind: "household", id: ids.household } },
        { ...publication, kind: "household", sourceId: "household", householdId: ids.household },
        { ...publication, kind: "membership", sourceId: "member", householdId: ids.household, personId: ids.bob },
        { ...publication, kind: "permission", sourceId: "credit", householdId: ids.household, personId: ids.bob,
          bankAccountId: ids.bank, direction: "credit" },
      ] } as const);
  } });
  registerAftertaxPremiumSourcePort({ publisherId: premiumPublisher, readOriginal(ref, event) {
    faults.onPremiumRead?.(ref.sourceId, event.eventAt);
    const original = premiums.get(ref.sourceId);
    if (!original || !sameObservation(event) || event.eventAt !== original.original.context.eventAt || faults.premium === ref.sourceId)
      return undefined;
    return observe("premium", faults.changedPremium === ref.sourceId ? { ...original, version: "withdrawn-revision" } : original);
  } });
  registerHouseholdWageOriginalProvider({ publisherId: wagePublisher, readOriginals({ sourceId, context: event }) {
    const original = wages.get(sourceId);
    if (!original || faults.wage === sourceId || !sameObservation(event) || original.transaction.date !== event.eventAt) return undefined;
    return observe("wage", { version: "household-wage-inventory/v1", publisherId: wagePublisher, sourceId,
      context: event, checkedAt: seenAt, completeThrough: seenAt, completeness: "complete", originals: [original] });
  } });
  registerHouseholdPayrollHealthProvider({ publisherId: healthPublisher, readActiveOriginal(query) {
    const original = health.get(query.sourceId);
    if (!original || !sameObservation(query.context) || original.event.eventAt !== query.context.eventAt) return undefined;
    if (faults.health === query.sourceId) return { context: query.context, completeThrough: seenAt,
      original: { ...original, transaction: original.payroll.transaction } };
    return observe("payrollHealth", { context: query.context, completeThrough: seenAt, original });
  } });
}

type Overlap = "plan-member" | "coverage-member" | "plan-payer" | "plan-unrelated";
function publishPremium(index: number, run: ReturnType<typeof context>, overlap?: Overlap) {
  const template = request(index), coverage = template.coverages[0]!;
  const planId = overlap?.startsWith("plan-") ? "plan:section125" : overlap ? "individual-plan" : `plan:alternating-${index % 2}`;
  const memberId = overlap === "plan-payer" ? domainId("person", testId(1098)) : ids.bob;
  const input: PremiumRequest = { householdId: ids.household, memberIds: [...new Set([ids.bob, memberId])], period: template.period,
    coordination: [], coverages: [{ ...coverage, householdId: ids.household, memberIds: [memberId], planId,
      id: overlap === "coverage-member" ? "section125" : "individual-coverage",
      route: { kind: "aftertax_bank", payerId: ids.bob, sourceAccountId: ids.bank, evidence: coverage.quote.source },
      eligibility: [{ memberId, householdId: ids.household, planId, eligible: true, evidence: coverage.quote.source }],
    }] };
  const { document, ref } = publishPremiumOriginal(index, input, run, premiumPublisher, bank("premiumBank"));
  premiums.set(ref.original.sourceId, document);
  return { ...document, confirmation: { ...document.confirmation, householdExpenseSource: ref } };
}

type RecurringOptions = { overlap?: Overlap; afterPremium?: boolean; reverse?: boolean;
  sameInstantCashFlowOrder?: VerticalSlice2Input["sameInstantCashFlowOrder"] };
function publishWage(index: number, premium: AftertaxPremiumOriginal, overlap: Overlap | undefined, options: RecurringOptions) {
  const period = premium.original.period;
  const month = period.start.slice(0, 7), year = month.slice(0, 4);
  const payday = options.sameInstantCashFlowOrder !== undefined ? premium.original.context.eventAt
    : instant(`${month}-${options.afterPremium ? "25" : "05"}T17:00:00.000Z`);
  const date = payday.slice(0, 10);
  const template = coverage(overlap ? "section125" : `alternating-${1 - index % 2}`, period.start.slice(0, 10), period.end.slice(0, 10), date);
  const owner = overlap === "plan-payer" ? ids.bob : ids.alice;
  const dependent = overlap === "plan-unrelated" || overlap === "plan-payer" ? domainId("person", testId(1099)) : ids.bob;
  const memberIds = [owner, dependent];
  if (template.route.kind !== "pretax_payroll") throw new Error("Expected Section 125 original");
  const electedCoverage = { ...template, householdId: ids.household, memberIds,
    route: { ...template.route, payerId: owner },
    eligibility: memberIds.map(memberId => ({ memberId, householdId: ids.household, planId: template.planId,
      eligible: true, evidence: template.quote.source })) };
  const plan: PremiumRequest = { householdId: ids.household, memberIds, coverages: [electedCoverage],
    period: { start: template.start, endExclusive: template.endExclusive }, coordination: [] };
  const { facts, bases } = payroll(electedCoverage, payday);
  const gross = money("1000"), incomeId = domainId("income", testId(1000 + index * 4));
  const expenseId = domainId("expense", testId(1001 + index * 4));
  const recurrence = domainId("primitive-instance", testId(1002 + index * 4));
  const transactionId = accountingTransactionId(`tx:recognition:income:${incomeId}:${payday}`);
  const occurrenceId = generatedOccurrenceKey({ scenarioId: context(1).scenarioId, primitiveInstanceId: recurrence,
    scheduledAt: payday, semanticEffectType: "income-recognition", economicTargetId: incomeId });
  const signed = { ...facts.withholding[0]!.election, id: `withholding:c1:${index}`, incomeId,
    ownerId: owner, depositAccountId: ids.bank };
  const traces = [
    calculationTraceRef(calculationTraceId(`payroll:${transactionId}:gross:${incomeId}`), []),
    calculationTraceRef(calculationTraceId(`payroll:withholding:${signed.id}:income:${incomeId}:owner:${owner}:employer:${signed.employerId}:occurrence:${occurrenceId}:year:${year}:jurisdiction:${signed.jurisdiction}:provenance:${signed.provenance}`)),
  ];
  const stream: RecurringIncomeStream = { id: incomeId, ownerId: owner, depositAccountId: ids.bank,
    baseMonthlyAmount: gross, start: period.start, end: period.end, growthBaseAt: payday, growthRate: Rate.fromDecimal("0", rateConvention.effectiveAnnual()),
    payrollWithholding: [signed], payrollTaxCreditAccountId: ids.bank,
    recurrence: { kind: "utc_monthly", anchor: payday, invalidDayPolicy: "skip" },
    primitiveIds: { recurrence, growth: domainId("primitive-instance", testId(1003 + index * 4)) } };
  const draft = { id: transactionId, date: payday, type: "payroll_income", traceRefs: traces };
  const creditId = taxBalanceIds("US:FEDERAL", year).creditPositionId;
  const credit = createAccountingLeg({ type: "asset", posting: "debit", entityId: creditId,
    amount: money("100"), quantity: Quantity.parse("100", Unit.of("usd_tax_credit")) });
  const cash = (amount: string) => createAccountingLeg({ type: "cash", posting: "debit", accountId: ids.bank, amount: money(amount), cashFlowClass: "operating" });
  const income = createAccountingLeg({ type: "income", posting: "credit", amount: gross });
  const transaction = createAccountingTransaction({ ...draft, legs: [credit,
    createAccountingLeg({ type: "expense", posting: "debit", entityId: expenseId, amount: money("200") }), cash("700"), income] });
  const source = { ...facts.source, sourceId: `section125:${index}`, electionId: `election:c1:${index}`,
    claimId: `claim:c1:${index}`, incomeId, transactionId, occurrenceId, ownerId: owner,
    householdId: ids.household, bankAccountId: ids.bank, periodStart: period.start, periodEnd: period.end };
  const event = { runId: context(1).runId, eventId: transactionId, eventAt: payday, asOf: seenAt, dataCutoff: seenAt };
  const healthSource = { version: "household-payroll-health-source/v1", publisherId: healthPublisher, sourceId: source.sourceId } as const;
  health.set(source.sourceId, { revisionId: "1", status: "active", expenseId, premiumRequest: plan, transaction, event,
    legalBases: bases.map(base => ({ ...base, before: gross, after: money("800") })),
    payroll: { ...facts, source, bankOwnerId: ids.household,
      transaction: createAccountingTransaction({ ...draft, legs: [credit, cash("900"), income] }),
      election: { ...facts.election, id: source.electionId, incomeId, ownerId: owner,
        evidenceWindow: { ...facts.election.evidenceWindow, sourceId: source.electionId } },
      deductionInventory: [source.claimId], contributions: [], withholding: [{ election: signed, amount: money("100") }] } });
  const wage: HouseholdWageOriginal = { ...revision, revisionId: "1", sourceId: `wage:${index}`,
    health: healthSource, stream, period, occurrenceId, gross, transaction, employerId: signed.employerId,
    householdId: ids.household, personId: owner, incomeId, bankAccountId: ids.bank };
  wages.set(wage.sourceId, wage);
  const configured: RecurringIncomeStream = { ...stream, householdWageSource: { version: "household-wage-source/v1",
    bank: owner === ids.bob ? bobWageBank : bank("wageBank"), health: healthSource,
    original: { version: "household-economic-original/v1", family: "wage", publisherId: wagePublisher,
      sourceId: wage.sourceId, revisionId: wage.revisionId, digest: householdWageOriginalDigest(wage) } } };
  return { configured, wage, creditId, claimId: source.claimId };
}

export function recurringFixture(count: number, options: RecurringOptions = {}) {
  wages.clear(); health.clear(); premiums.clear();
  delete faults.premium; delete faults.changedPremium; delete faults.wage; delete faults.health;
  const runContext = context(count + 1);
  const pairs = Array.from({ length: count }, (_, index) => {
    const overlap = index === count - 1 ? options.overlap : undefined;
    const premium = publishPremium(index, runContext, overlap);
    return { premium, ...publishWage(index, premium, overlap, options) };
  });
  const payables = [...new Set(pairs.map(({ premium }) => premium.confirmation.payable.liabilityId))];
  const opening = createAuthoritativeState({ accounts: {
    [ids.bank]: { id: ids.bank, kind: "checking", ownerId: ids.household, cash: money("10000") },
  }, liabilities: Object.fromEntries(payables.map(id => [id, { id, balance: money("0") }])) });
  const ordered = options.reverse ? [...pairs].reverse() : pairs;
  let kernel = compileHouseholdKernel({ reconciledOpeningState: opening, reconciledPrimitiveState: createPrimitiveRuntimeStateStore(),
    scenarioIdentity: runContext.scenarioId, executionMonths: count + 2, scenarioBindings: {},
    nonInvestmentPositionIds: [...new Set(pairs.map(pair => pair.creditId))],
    cashFlowInput: { householdId: ids.household, ownerId: ids.alice, baseCurrency: USD, cashAccountId: ids.bank,
      expensePayableLiabilityId: payables[0]!, incomes: ordered.map(pair => pair.configured), expenses: [], events: [],
      ...(options.sameInstantCashFlowOrder === undefined ? {} : { sameInstantCashFlowOrder: options.sameInstantCashFlowOrder }) },
  }, runContext.simulationStart);
  for (const { premium } of ordered) {
    const attachment = attachAftertaxPremiums({ kernel, runContext, request: premium.request, confirmed: [premium.confirmation],
      asOf: civilDate(runContext.asOf.slice(0, 10)), representations: [] });
    if (attachment.admittedOperationIds.length !== 1) throw new Error(JSON.stringify(attachment.diagnostics));
    kernel = attachment.kernel;
  }
  if (options.reverse) kernel = applyHouseholdExecutionOverlay(kernel, { participants: [...kernel.executable.participants!].reverse() });
  return { kernel, runContext, pairs, opening };
}
