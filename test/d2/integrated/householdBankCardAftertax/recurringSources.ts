import { accountingTransactionId, createAccountingLeg, createAccountingTransaction } from "../../../../src/accounting/index.js";
import { domainId, generatedOccurrenceKey } from "../../../../src/identity/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../src/lineage/index.js";
import { createAuthoritativeState } from "../../../../src/state/index.js";
import { aftertaxPremiumOriginalDigest, attachAftertaxPremiums, registerAftertaxPremiumSourcePort,
  type AftertaxPremiumOriginal } from "../../../../src/simulation/d2/integration/aftertaxPremiums/index.js";
import { registerHouseholdPayrollHealthProvider, type HouseholdPayrollHealthOriginal } from "../../../../src/simulation/d2/health/premiums/payrollBinding/index.js";
import { householdWageOriginalDigest, registerHouseholdWageOriginalProvider,
  type HouseholdWageOriginal } from "../../../../src/simulation/d2/integration/householdWages/index.js";
import { registerHouseholdBankOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { compileHouseholdKernel, applyHouseholdExecutionOverlay } from "../../../../src/simulation/householdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { taxBalanceIds } from "../../../../src/simulation/tax/participant.js";
import type { RecurringIncomeStream } from "../../../../src/simulation/verticalSlice2.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, Quantity, Rate, rateConvention, Unit, USD } from "../../../../src/values/index.js";
import { bank as templateBank, coverage, household, payroll, person, scenario } from "../../health/premiums/payrollBinding/fixtures.js";
import { bank, context, ids, installBank, revision, sameObservation, seenAt } from "../jointHousehold/s8Five/bank.js";
import { mapDocument, observe, testId } from "../jointHousehold/s8Five/sourceMeter.js";
import { premiumOriginal, source, ids as premiumIds } from "./scenario.js";

const wagePublisher = "c1-employer-wage";
const healthPublisher = "c1-employer-section125";
const premiumPublisher = "c1-independent-insurer";
const bobWageBank = { publisherId: "c1-independent-bank", sourceId: "bob-wage" };
const wages = new Map<string, HouseholdWageOriginal>();
const health = new Map<string, HouseholdPayrollHealthOriginal>();
const premiums = new Map<string, AftertaxPremiumOriginal>();
export const faults: { premium?: string; wage?: string } = {};

export function installRecurringSources(): void {
  installBank();
  registerHouseholdBankOriginalProvider({ publisherId: bobWageBank.publisherId, readOriginals(query) {
    const event = query.context;
    if (query.sourceId !== bobWageBank.sourceId || !sameObservation(event) || event.personId !== ids.bob ||
        event.householdId !== ids.household || event.bankAccountId !== ids.bank || event.direction !== "credit") return undefined;
    const publication = { ...revision, revisionId: "1" };
    return { version: "household-bank-original-inventory/v1", publisherId: bobWageBank.publisherId, query,
      checkedAt: seenAt, completeThrough: seenAt, completeness: "complete", originals: [
        { ...publication, kind: "account", sourceId: "deed", bankAccountId: ids.bank, accountKind: "checking",
          owner: { kind: "household", id: ids.household } },
        { ...publication, kind: "household", sourceId: "household", householdId: ids.household },
        { ...publication, kind: "membership", sourceId: "member", householdId: ids.household, personId: ids.bob },
        { ...publication, kind: "permission", sourceId: "credit", householdId: ids.household, personId: ids.bob,
          bankAccountId: ids.bank, direction: "credit" },
      ] };
  } });
  registerAftertaxPremiumSourcePort({ publisherId: premiumPublisher, readOriginal(ref, event) {
    return observe("premium", sameObservation(event) && faults.premium !== ref.sourceId ? premiums.get(ref.sourceId) : undefined);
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
    return observe("payrollHealth", { context: query.context, completeThrough: seenAt, original });
  } });
}

type Overlap = "plan-member" | "coverage-member" | "plan-payer" | "plan-unrelated";
function publishPremium(index: number, overlap?: Overlap) {
  const original = mapDocument(premiumOriginal(index), field => field.replaceAll(premiumIds.household, ids.household)
    .replaceAll(premiumIds.other, ids.bob).replaceAll(premiumIds.bank, ids.bank)
    .replaceAll("elected-coverage", overlap === "coverage-member" ? "section125" : "individual-coverage")
    .replaceAll("health-plan", overlap?.startsWith("plan-") ? "plan:section125" : overlap ? "individual-plan" : `plan:alternating-${index % 2}`));
  const run = context(1);
  const occurrenceId = generatedOccurrenceKey({ scenarioId: run.scenarioId, scheduledAt: original.original.context.eventAt,
    primitiveInstanceId: original.confirmation.primitiveIds.recurrence, semanticEffectType: "expense-recognition",
    economicTargetId: original.confirmation.expenseId });
  const ref = { ...source(index), bank: bank("premiumBank"), beneficiary: ids.bob,
    original: { ...source(index).original, publisherId: premiumPublisher, digest: aftertaxPremiumOriginalDigest(original) } };
  const doc: AftertaxPremiumOriginal = { ...original, original: { ...original.original,
    occurrenceId, context: { ...original.original.context, runId: run.runId, asOf: seenAt, dataCutoff: seenAt },
    checkedAt: seenAt, completeThrough: seenAt, witness: { ...original.original.witness, original: ref.original } } };
  premiums.set(ref.original.sourceId, doc);
  return { ...doc, confirmation: { ...doc.confirmation, householdExpenseSource: ref } };
}

function publishWage(index: number, premium: AftertaxPremiumOriginal, overlap: Overlap | undefined, afterPremium: boolean) {
  const period = premium.original.period;
  const month = period.start.slice(0, 7), year = month.slice(0, 4), date = `${month}-${afterPremium ? "25" : "05"}`;
  const payday = instant(`${date}T17:00:00.000Z`);
  const template = coverage(overlap ? "section125" : `alternating-${1 - index % 2}`, period.start.slice(0, 10), period.end.slice(0, 10), date);
  const owner = overlap === "plan-payer" ? ids.bob : ids.alice;
  const transplant = <T>(value: T): T => mapDocument(value, field => field.replaceAll(household, ids.household)
    .replaceAll(person, owner).replaceAll(templateBank, ids.bank)
    .replaceAll("child", overlap === "plan-unrelated" || overlap === "plan-payer" ? "other-dependent" : ids.bob));
  const { facts, bases } = transplant(payroll(template, payday));
  const plan = transplant(scenario([template]).request);
  const gross = money("1000"), incomeId = domainId("income", testId(1000 + index * 4));
  const expenseId = domainId("expense", testId(1001 + index * 4));
  const recurrence = domainId("primitive-instance", testId(1002 + index * 4));
  const transactionId = accountingTransactionId(`tx:recognition:income:${incomeId}:${payday}`);
  const occurrenceId = generatedOccurrenceKey({ scenarioId: context(1).scenarioId, primitiveInstanceId: recurrence,
    scheduledAt: payday, semanticEffectType: "income-recognition", economicTargetId: incomeId });
  const signed = { ...facts.withholding[0]!.election, incomeId };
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
  const source = { ...facts.source, incomeId, transactionId, occurrenceId };
  const event = { runId: context(1).runId, eventId: transactionId, eventAt: payday, asOf: seenAt, dataCutoff: seenAt };
  const healthSource = { version: "household-payroll-health-source/v1", publisherId: healthPublisher, sourceId: source.sourceId } as const;
  health.set(source.sourceId, { revisionId: "1", status: "active", expenseId, premiumRequest: plan, transaction, event,
    legalBases: bases.map(base => ({ ...base, before: gross, after: money("800") })),
    payroll: { ...facts, source, bankOwnerId: ids.household,
      transaction: createAccountingTransaction({ ...draft, legs: [credit, cash("900"), income] }),
      election: { ...facts.election, incomeId }, contributions: [], withholding: [{ election: signed, amount: money("100") }] } });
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

export function recurringFixture(count: number, options: { overlap?: Overlap; afterPremium?: boolean; reverse?: boolean } = {}) {
  wages.clear(); health.clear(); premiums.clear();
  delete faults.premium; delete faults.wage;
  const runContext = context(count + 1);
  const pairs = Array.from({ length: count }, (_, index) => {
    const overlap = index === count - 1 ? options.overlap : undefined;
    const premium = publishPremium(index, overlap);
    return { premium, ...publishWage(index, premium, overlap, options.afterPremium ?? false) };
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
      expensePayableLiabilityId: payables[0]!, incomes: ordered.map(pair => pair.configured), expenses: [], events: [] },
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
