import { describe, expect, it } from "vitest";
import { accountingTransactionId, assertBalanced, createAccountingLeg, createAccountingTransaction } from "../../../../src/accounting/index.js";
import { stableContributionRuleId } from "../../../../src/application/compiler/contributionAuthoring.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../src/funding/index.js";
import { domainId, generatedOccurrenceKey } from "../../../../src/identity/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../src/lineage/index.js";
import { contributionCharacters } from "../../../../src/rules/contribution2026.js";
import { applyD2SettlementAtomically, applyFsaRestrictedStateEventAtomically, applyRestrictedFsaMedicalOriginalAtomically, authoritativeCheckpointDelta,
  authoritativeFsaOpeningTransfer, authoritativeFsaRestrictedPlan, cloneAuthoritativeState,
  createAuthoritativeState, restoreAuthoritativeCheckpointDelta, snapshotAuthoritativeCheckpoint } from "../../../../src/state/index.js";
import { fsaScopeId, type FsaIdentity, type FsaPlan, type FsaReceipt, type FsaRequest } from "../../../../src/simulation/d2/health/fsa/index.js";
import { fsaPayrollDigest, type FsaOriginalContribution } from "../../../../src/simulation/d2/health/fsa/payrollBinding/index.js";
import { qualifyHouseholdPayrollHealth, registerHouseholdPayrollHealthProvider } from "../../../../src/simulation/d2/health/premiums/payrollBinding/index.js";
import { fsaPayrollExpenseId, fsaRestrictedOriginalDigest, registerFsaRestrictedOriginalPublisher,
  type FsaRestrictedOriginal } from "../../../../src/simulation/d2/integration/healthShared/originals.js";
import type { FsaEventReference } from "../../../../src/simulation/d2/integration/healthShared/contracts.js";
import { registerFsaCashSourceProvider, type FsaCashSource } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { originalRegistration, originalTransaction, qualifyFsaCashOriginal, qualifyFsaCashSource } from "../../../../src/simulation/d2/integration/fsaCash/source.js";
import { registerFsaYearChainOriginalProvider, type FsaYearOriginalInventory, type FsaYearOriginalRole,
  type FsaYearOriginalRoles } from "../../../../src/simulation/d2/health/fsa/yearChain/originalBinding/index.js";
import { registerHouseholdBankOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { householdWageOriginalDigest, registerHouseholdWageOriginalProvider,
  type HouseholdWageOriginal, type HouseholdWageSourceRef } from "../../../../src/simulation/d2/integration/householdWages/index.js";
import { compileHouseholdKernel, runHouseholdForecastSummary, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { payrollContributionCandidate, type PayrollContributionAllocation } from "../../../../src/simulation/payrollContributions.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { createHouseholdTaxParticipant, taxBalanceIds } from "../../../../src/simulation/tax/participant.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, Quantity, Rate, rateConvention, Ratio, SHARE, USD, Unit } from "../../../../src/values/index.js";
import { employee, evidence, grant, window, request } from "../../health/fsa/payrollBinding/fixtures.js";
import { bank, coverage, household, payroll, person, scenario } from "../../health/premiums/payrollBinding/fixtures.js";
import { taxRule } from "../../../fixtures/t1aTaxRules.js";
import { provenance, source as medicalSource } from "../fsaCash/scenario.js";

const id = (n: number) => `43910000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const start = instant("2026-01-01T00:00:00.000Z");
const payday = instant("2026-01-15T17:00:00.000Z");
const period = { start, end: instant("2026-02-01T00:00:00.000Z") };
const known = instant("2025-12-01T00:00:00.000Z");
const jurisdiction = "US:FEDERAL";
const employer = "synthetic-c1-c3-employer";
const scope: FsaIdentity = { householdId: household, personId: person, employerId: employer, planId: "health-fsa", planYearId: "2026" };
const scopeKey = fsaScopeId(scope);
const gross = money("2000");
const retirement = domainId("account", id(3));
const position = domainId("position", id(4));
const incomeId = domainId("income", id(5));
const expenseId = domainId("expense", id(6));
const payable = domainId("liability", id(7));
const recurrence = domainId("primitive-instance", id(8));
const credit = taxBalanceIds(jurisdiction, "2026");
const transactionId = accountingTransactionId(`tx:recognition:income:${incomeId}:${payday}`);
const successorScope = { ...scope, planYearId: "2027" };
const successorYear = { start: civilDate("2027-01-01"), endExclusive: civilDate("2028-01-01") };
const closeAt = instant("2027-04-01T18:00:00.000Z");
const medicalOriginals = new Map<string, FsaCashSource>();
registerFsaCashSourceProvider({ lookup: id => medicalOriginals.get(id) });

function fixture(key: string, ownBank: boolean, options: {
  readonly missingLaw?: boolean; readonly missingFunding?: boolean; readonly highFsa?: boolean; readonly zeroFsa?: boolean;
  readonly incomeContributionExclusion?: string;
  readonly lifecycle?: boolean;
  readonly noPremium?: boolean;
} = {}) {
  const cutoff = options.lifecycle ? instant("2027-04-01T23:59:59.999Z") : instant("2026-01-31T23:59:59.999Z");
  const receivingOwner = ownBank ? person : household;
  const rule = taxRule(1, { jurisdiction, effectiveFrom: start, effectiveUntil: instant("2027-01-01T00:00:00.000Z"),
    income: { ...taxRule().income!, standardDeduction: money("0") },
    payroll: [{ key: "synthetic-payroll", rate: Ratio.parse("0.1"), basis: "per_employee", threshold: money("0") }] });
  const runContext = createRunContext({ simulationStart: start, simulationEnd: period.end, asOf: cutoff, dataCutoff: cutoff,
    runId: runId(id(1)), scenarioId: scenarioId(id(2)), baseCurrency: USD });
  const occurrenceId = generatedOccurrenceKey({ scenarioId: runContext.scenarioId, primitiveInstanceId: recurrence,
    scheduledAt: payday, semanticEffectType: "income-recognition", economicTargetId: incomeId });
  const context = { runId: runContext.runId, eventId: transactionId, eventAt: payday, asOf: cutoff, dataCutoff: cutoff,
    householdId: household, personId: person, bankAccountId: bank, direction: "credit" as const };
  const plan = coverage("synthetic-premium", "2026-01-01", "2026-02-01", "2026-01-15", employer);
  const premiumPlan = { ...plan, quote: { ...plan.quote, gross: money("1000"), member: money("300"), employer: money("700") } };
  const raw = payroll(premiumPlan, payday);
  const election = { ...raw.facts.withholding[0]!.election, incomeId,
    calculation: { kind: "fixed" as const, amount: money("150") } };
  const withholding = [election];
  const allocation: PayrollContributionAllocation = {
    id: "retirement", priority: 1, accountId: retirement, positionId: position,
    calculation: { kind: "fixed", amount: money("100") }, vestedFraction: "1",
    policy: { character: "traditional_401k", personId: person, householdId: household,
      facts: { taxYear: 2026, ageAtYearEnd: 36, eligiblePlanCompensation: money("100000") }, excessPolicy: "reject",
      limits: (["401k_additions", "401k_elective"] as const).map(kind => ({
        kind, ruleId: stableContributionRuleId(person, kind, 2026),
        target: { targetType: "person" as const, targetId: person },
        bucketKey: kind === "401k_additions" ? "401k_additions:synthetic" : kind,
        includedCharacters: contributionCharacters(kind),
      })) },
  };
  const traceRefs = [
    calculationTraceRef(calculationTraceId(`payroll:${transactionId}:gross:${incomeId}`),
      allocation.policy.limits.map(binding => domainId("tax-rule", binding.ruleId))),
    calculationTraceRef(calculationTraceId(`payroll:withholding:${election.id}:income:${incomeId}:owner:${person}:employer:${employer}:occurrence:${occurrenceId}:year:2026:jurisdiction:${jurisdiction}:provenance:${election.provenance}`)),
  ];
  const tx = { id: transactionId, date: payday, type: "payroll_income", traceRefs };
  const cash = (amount: string) => createAccountingLeg({ type: "cash", posting: "debit", accountId: bank, amount: money(amount), cashFlowClass: "operating" });
  const income = createAccountingLeg({ type: "income", posting: "credit", amount: gross });
  const assets = [
    createAccountingLeg({ type: "asset", posting: "debit", entityId: position, amount: money("100"), quantity: Quantity.parse("1", SHARE) }),
    createAccountingLeg({ type: "asset", posting: "debit", entityId: credit.creditPositionId, amount: money("150"),
      quantity: Quantity.parse("150", Unit.of("usd_tax_credit")) }),
  ];
  const premium = createAccountingLeg({ type: "expense", posting: "debit", entityId: expenseId, amount: money("300") });
  const deductions = options.noPremium ? assets : [...assets, premium];
  const noFsa = createAccountingTransaction({ ...tx, legs: [...deductions, cash(options.noPremium ? "1750" : "1450"), income] });
  const template = employee();
  if (template.row.funding.kind !== "employee") throw new Error("Expected employee fixture");
  const fsaExpense = createAccountingLeg({ type: "expense", posting: "debit",
    entityId: fsaPayrollExpenseId(scope, template.row.claimId), amount: money("100") });
  const final = options.zeroFsa ? noFsa : createAccountingTransaction({ ...tx,
    legs: [...deductions, fsaExpense, cash(options.noPremium ? "1650" : "1350"), income] });
  const inventory = {
    contributions: [{ id: `${transactionId}:${allocation.id}`, character: "traditional_401k" as const, amount: money("100") }],
    withholding: [{ election, amount: money("150") }],
  };
  const bases = raw.bases.slice(0, 2).map(base => ({ ...base, ruleId: rule.id, ruleVersion: rule.version,
    before: money(base.regime === "income" ? "1900" : "2000"), exclusion: money("300"),
    after: money(base.regime === "income" ? "1600" : "1700") }));
  const health = { revisionId: "1", status: "active" as const, expenseId, transaction: noFsa, legalBases: bases,
    premiumRequest: scenario([premiumPlan]).request, event: context,
    payroll: { ...raw.facts, ...inventory, bankOwnerId: receivingOwner, gross,
      source: { ...raw.facts.source, incomeId, transactionId, occurrenceId },
      election: { ...raw.facts.election, incomeId }, requiredBases: bases,
      transaction: createAccountingTransaction({ ...tx, legs: [...assets, cash("1750"), income] }) },
  };
  const healthSource = { version: "household-payroll-health-source/v1" as const, publisherId: `${key}:premium`, sourceId: health.payroll.source.sourceId };
  registerHouseholdPayrollHealthProvider({ publisherId: healthSource.publisherId, readActiveOriginal: query =>
    query.sourceId === healthSource.sourceId ? { context: query.context, completeThrough: query.context.dataCutoff, original: health } : undefined });
  const qualifiedPremium = qualifyHouseholdPayrollHealth(healthSource, context);
  const bankPublisher = `${key}:bank`;
  const publication = { revisionId: "1", status: "active" as const, publishedAt: known, knownAt: known, effectiveFrom: start, effectiveUntil: period.end };
  registerHouseholdBankOriginalProvider({ publisherId: bankPublisher, readOriginals: query => query.sourceId === "paycheck"
    ? { version: "household-bank-original-inventory/v1", publisherId: bankPublisher, query, checkedAt: query.context.asOf,
      completeThrough: query.context.dataCutoff, completeness: "complete", originals: [
        { ...publication, kind: "account", sourceId: "account", bankAccountId: bank, accountKind: "checking",
          owner: ownBank ? { kind: "person", id: person } : { kind: "household", id: household } },
        { ...publication, kind: "household", sourceId: "household", householdId: household },
        { ...publication, kind: "membership", sourceId: "membership", householdId: household, personId: person },
        { ...publication, kind: "permission", sourceId: "credit", householdId: household, personId: person, bankAccountId: bank, direction: "credit" },
      ] } : undefined });
  const fsaBases = bases.map(b => ({ ...b, before: options.noPremium ? b.before : b.after,
    exclusion: money(b.regime === "income" && !options.zeroFsa ? "100" : "0"),
    after: money(options.noPremium
      ? (b.regime === "income" ? (options.zeroFsa ? "1900" : "1800") : "2000")
      : (b.regime === "income" ? (options.zeroFsa ? "1600" : "1500") : "1700")), legalPlanSourceId: `fsa:${b.regime}`,
    legalPlanSourceVersion: "synthetic/v1", publishedAt: known, knownAt: known,
    effectiveFrom: window("law").effectiveFrom, effectiveUntil: window("law").effectiveUntil }));
  const row: FsaOriginalContribution = { ...template.row, election: { ...template.row.election, scope, memberId: person,
    annualEmployee: money(options.highFsa ? "2000" : options.lifecycle ? "975" : "1000"),
    annualEmployer: money(options.lifecycle ? "25" : "0") },
    contribution: { ...template.row.contribution, ...scope, sourceAccountId: incomeId,
      amount: money(options.highFsa ? "1450.01" : options.zeroFsa ? "0" : "100") },
    funding: { kind: "employee", paycheck: { ...template.row.funding.paycheck, incomeId, transactionId, occurrenceId,
      ownerId: person, householdId: household, employerId: employer, employmentId: health.payroll.employmentId,
      periodStart: start, periodEnd: period.end, gross, netCash: money(options.noPremium ? "1750" : "1450"), signedJournalDigest: fsaPayrollDigest(noFsa),
      bank: { ...template.row.funding.paycheck.bank, ownerId: receivingOwner, householdId: household,
        ...(ownBank ? {} : { householdRoute: { publisherId: bankPublisher, sourceId: "paycheck" } }) },
      contributions: inventory.contributions.map(c => ({ ...c, positionId: position })), withholding: inventory.withholding,
      premiumInventory: { version: "fsa-paycheck-premium-inventory/v1",
        deduction: options.noPremium ? null :
          { expenseId, amount: money("300"), evidence: window("premium"), original: qualifiedPremium.witness.original } } } },
    wageBases: { complete: !options.missingLaw, required: [jurisdiction], facts: fsaBases.map(b => ({
      jurisdiction, regime: b.regime, ruleId: b.ruleId, evidence: window(b.legalPlanSourceId),
      existingContributionTreatment: { ruleVersion: rule.version, rows: [{
        contributionId: inventory.contributions[0]!.id, amount: money("100"),
        exclusion: money(b.regime === "income" ? options.incomeContributionExclusion ?? "100" : "0"),
      }] },
    })) },
  };
  const base = request();
  const year: FsaPlan = { ...base.plan, ...scope, annualElection: row.election.annualEmployee, employerContribution: row.election.annualEmployer,
    planEvidence: evidence("health_fsa_plan", scopeKey), members: [{ memberId: person, coverage: base.plan.coverage,
      evidence: evidence("health_fsa_member", [scopeKey, person].map(encodeURIComponent).join("/")) }],
    yearEnd: options.lifecycle ? { kind: "carryover", planCap: money("100"), legalCap: money("150"),
      nextEnrollment: { ...successorScope, period: successorYear, enrolled: true,
        evidence: evidence("health_fsa_next_enrollment", fsaScopeId(successorScope)) } } : base.plan.yearEnd };
  const at = (date: string) => ({ ...base, plan: year, evaluatedAt: civilDate(date), historyThrough: civilDate(date),
    historyEvidence: evidence("health_fsa_complete_history", scopeKey) });
  const open: FsaRestrictedOriginal = { ...publication, eventId: "open", effectiveAt: start, kind: "open", request: at("2026-01-01") };
  const event: FsaRestrictedOriginal = { ...publication, eventId: "salary", effectiveAt: payday, kind: "payroll",
    contributionId: row.contribution.contributionId, request: { ref: window("payroll-request"), planRef: window(year.planEvidence.ruleSnapshotId),
      lawRef: window(year.law!.evidence.ruleSnapshotId), request: { ...at("2026-01-15"), payroll: [row.contribution] } },
    contributions: [row], journals: [{ ref: template.row.funding.paycheck.journal, transaction: noFsa }], final, wageBases: fsaBases };
  const publisherId = `${key}:fsa`;
  const documents = new Map([[open.eventId, open], [event.eventId, event]] as [string, FsaRestrictedOriginal][]);
  let reads = 0;
  let unavailableAt = Number.POSITIVE_INFINITY;
  registerFsaRestrictedOriginalPublisher({ publisherId, readActive: query => {
    if (query.eventId === "salary" && ++reads >= unavailableAt) return undefined;
    const original = documents.get(query.eventId);
    return original && { completeThrough: query.context.dataCutoff, original };
  } });
  const ref = (doc: FsaRestrictedOriginal): FsaEventReference => ({ version: "fsa-restricted-original/v1",
    publisherId, scope, eventId: doc.eventId, digest: fsaRestrictedOriginalDigest(doc) });
  const fsa = ref(event);
  const stream = { id: incomeId, ownerId: person, depositAccountId: bank, baseMonthlyAmount: gross, start, end: period.end,
    recurrence: { kind: "utc_monthly", anchor: payday, invalidDayPolicy: "skip" } as const, growthBaseAt: payday,
    growthRate: Rate.fromDecimal("0", rateConvention.effectiveAnnual()), primitiveIds: { recurrence, growth: domainId("primitive-instance", id(9)) },
    payrollContributions: [allocation], payrollWithholding: withholding, payrollTaxCreditAccountId: bank };
  const premiumSource = options.noPremium ? {} : { health: healthSource };
  const wage: HouseholdWageOriginal = { ...publication, ...premiumSource, fsa, stream, gross, transaction: final, occurrenceId, incomeId,
    sourceId: "wage", bankAccountId: bank, householdId: household, personId: person, employerId: employer,
    employmentId: health.payroll.employmentId, period };
  const wagePublisher = `${key}:wage`;
  registerHouseholdWageOriginalProvider({ publisherId: wagePublisher, readOriginals: query => query.sourceId === "wage"
    ? { version: "household-wage-inventory/v1", publisherId: wagePublisher, sourceId: "wage", context: query.context,
      checkedAt: query.context.asOf, completeThrough: query.context.dataCutoff, completeness: "complete", originals: [wage] } : undefined });
  const source: HouseholdWageSourceRef = { version: "household-wage-source/v1", ...premiumSource, fsa,
    bank: { publisherId: bankPublisher, sourceId: "paycheck" }, original: { version: "household-economic-original/v1",
      family: "wage", publisherId: wagePublisher, sourceId: "wage", revisionId: wage.revisionId, digest: householdWageOriginalDigest(wage) } };
  const opening = createAuthoritativeState({ accounts: {
    [bank]: { id: bank, ownerId: receivingOwner, kind: "checking", cash: money("0") },
    [retirement]: { id: retirement, ownerId: person, kind: "retirement", cash: money("0") } },
    positions: { [position]: { id: position, accountId: retirement, quantity: Quantity.parse("0", SHARE), price: money("100"), carryingValue: money("0") } },
    liabilities: { [payable]: { id: payable, balance: money("0") } },
  });
  applyFsaRestrictedStateEventAtomically(opening, ref(open), { ...context, eventAt: start });
  const post = () => payrollContributionCandidate(opening, { id: transactionId, householdId: household, ownerId: person, incomeId,
    occurrenceId, at: payday, gross, depositAccountId: bank, allocations: [allocation], withholding, taxCreditAccountId: bank,
    householdWage: { source, context, stream, period }, runContext });
  const forecastInput = () => {
    const tax = createHouseholdTaxParticipant({ catalog: [rule], filingStatus: "single", simulationStart: start, ownerId: household,
      incomes: [{ id: incomeId, ownerId: person, employerId: employer, incomeType: "salary", taxCharacter: "ordinary", grossOrNet: "gross",
        start: "2026-01-01", eligibility: [], residence: [{ state_jurisdiction: "TEST:RESIDENCE", effective_date: "2026-01-01" }],
        work: [{ state_jurisdiction: "TEST:SERVICE", effective_date: "2026-01-01", allocation: "1" }] }],
      eligibility: [], diagnostics: [], payments: [], payrollWithholding: withholding, settlements: [], refundAccountId: bank,
      ...(options.missingFunding ? {} : { fundingPolicy: createFundingPolicy({ id: fundingPolicyId(`${key}:tax`),
        orderedSources: [{ kind: "cash_account", accountId: bank }], allowPartial: false, insufficientFundsBehavior: "unfunded" }) }),
    });
    const kernel = compileHouseholdKernel({ executionMonths: 1, scenarioIdentity: runContext.scenarioId, scenarioBindings: {},
      reconciledPrimitiveState: createPrimitiveRuntimeStateStore(), participants: [tax], reconciledOpeningState: opening,
      nonInvestmentPositionIds: [credit.creditPositionId], cashFlowInput: { householdId: household, ownerId: person, cashAccountId: bank,
        expensePayableLiabilityId: payable, baseCurrency: USD, expenses: [], events: [], incomes: [{ ...stream, householdWageSource: source }] },
    }, start);
    return { kernel, runContext };
  };
  return { opening, post, context, year, at, ref, documents, payrollEvent: event, row,
    forecast: () => runHouseholdForecastSummary(forecastInput()),
    detail: () => runHouseholdKernel({ ...forecastInput(), resultTier: "detail" }),
    reference: () => {
      const { kernel, runContext } = forecastInput();
      return runReference({ compiled: kernel.executable, runContext });
    }, qualifiedPremium,
    withdrawAfter: (n: number) => { unavailableAt = reads + n; } };
}

describe("actual health FSA payroll", () => {
  it.each([true, false])("posts the independently signed composed paycheck with person BANK=%s", ownBank => {
    const f = fixture(`439:route:${ownBank}`, ownBank);
    const actual = f.post();
    expect(actual.transactions).toHaveLength(1);
    assertBalanced(actual.transactions[0]!);
    expect(actual.state.accounts[bank]!.cash).toEqual(money("1350"));
    expect(actual.state.positions[position]!.carryingValue).toEqual(money("100"));
    expect(actual.state.positions[credit.creditPositionId]!.carryingValue).toEqual(money("150"));
    expect(actual.transactions[0]!.legs.filter(leg => leg.type === "expense").map(leg => leg.amount)).toEqual([money("300"), money("100")]);
    expect(f.qualifiedPremium.payrollHealth.deduction.employerAmount).toEqual(money("700"));
    expect(authoritativeFsaRestrictedPlan(actual.state, scope)?.balance).toMatchObject({ employeeFunded: money("100"), currentRemaining: money("1000") });
    expect(authoritativeFsaRestrictedPlan(f.opening, scope)?.balance.employeeFunded).toEqual(money("0"));
    const initial = snapshotAuthoritativeCheckpoint(f.opening);
    const delta = authoritativeCheckpointDelta(actual.state, initial, (a, b) => canonicalSerialize(a) === canonicalSerialize(b));
    const restored = restoreAuthoritativeCheckpointDelta(initial, delta);
    expect(canonicalSerialize(restored)).toBe(canonicalSerialize(actual.state));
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

  it("uses independently signed FSA-only payroll in the direct, summary and reference writers", () => {
    const f = fixture("439:fsa-only", true, { noPremium: true });
    const direct = f.post();
    expect(direct.transactions[0]?.legs.filter(leg => leg.type === "expense").map(leg => leg.amount)).toEqual([money("100")]);
    expect(direct.state.accounts[bank]!.cash).toEqual(money("1650"));
    for (const actual of [f.forecast(), f.reference()]) {
      expect(actual.periods, JSON.stringify(actual.diagnostics)).toHaveLength(1);
      expect(actual.state.accounts[bank]!.cash).toEqual(money("1650"));
      expect(actual.state.liabilities[credit.liabilityId]?.balance).toEqual(money("230"));
      expect(actual.state.positions[credit.creditPositionId]?.carryingValue).toEqual(money("0"));
    }
  });

  it("rejects a single cent over signed cash capacity without advancing state", () => {
    const f = fixture("439:capacity", true, { highFsa: true });
    const before = canonicalSerialize(f.opening);
    expect(() => f.post()).toThrow("FSA_ORIGINAL_PAYCHECK_INVALID");
    expect(canonicalSerialize(f.opening)).toBe(before);
  });

  it("rolls back a publication withdrawal during canonical payroll admission", () => {
    const f = fixture("439:withdraw", false);
    const before = canonicalSerialize(f.opening);
    f.withdrawAfter(5);
    expect(() => f.post()).toThrow();
    expect(canonicalSerialize(f.opening)).toBe(before);
  });

  it("preserves a single signed payroll, medical and capped carryover lifecycle through cold and delta restore", () => {
    const f = fixture("439:canonical-lifecycle", true, { lifecycle: true });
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
    for (const [key, amount, paid, settled, remaining, postDebit] of [
      ["first", "200", "2026-01-20", "2026-01-22", "800", "1150"],
      ["second", "620", "2026-03-10", "2026-03-12", "180", "730"],
    ] as const) {
      const raw = medicalSource(`canonical-${key}`, amount, paid, settled);
      const template = raw.request.receipts[0]!;
      if (template.payment.status !== "paid" || !template.decision || !template.destination) throw new Error("Expected paid medical facts");
      claims.push({ ...template, ...scope, memberId: person, incurredAmount: money(amount),
        payment: { ...template.payment, amount: money(amount) }, decision: { ...template.decision, eligibleAmount: money(amount) },
        destination: { ...template.destination, accountId: bank, householdId: household, ownerId: person,
          evidence: evidence("health_fsa_destination", bank) } });
      const sourceRequest = { ...f.at(settled), receipts: [...claims], payroll: payrollHistory };
      const original = { ...raw.original, ...scope, memberId: person, bankAccountId: bank,
        amount: money(amount), bankCashBefore: money("1350") };
      const deposit = { ...raw.deposit, bankAccountId: bank, householdId: household, ownerId: person, bankCashBefore: money(postDebit) };
      const event: FsaRestrictedOriginal = { ...stamp(`reimburse-${key}`, deposit.settledAt), kind: "reimbursement", request: sourceRequest,
        medicalProofId: original.proofId, medicalReceiptId: original.medicalReceiptId, expensePaymentId: original.expensePaymentId,
        receiptId: `fsa-cash:${encodeURIComponent(raw.sourceId)}:receipt` };
      f.documents.set(event.eventId, event);
      const restrictedContext = { ...f.context, eventAt: deposit.settledAt };
      const cash = { ...raw, request: sourceRequest, provenance: provenance(sourceRequest).map(row =>
        ({ ...row, publishedAt: known, knownAt: known })), original, deposit,
        restricted: { reference: f.ref(event), context: { runId: restrictedContext.runId, eventAt: restrictedContext.eventAt,
          asOf: restrictedContext.asOf, dataCutoff: restrictedContext.dataCutoff } } };
      medicalOriginals.set(cash.sourceId, cash);
      originals.push(cash);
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
      expect(authoritativeFsaRestrictedPlan(state, scope)?.balance.currentRemaining).toEqual(money(remaining));
    }
    const successorPlan: FsaPlan = { ...f.year, ...successorScope, period: successorYear, coverage: successorYear,
      planEvidence: evidence("health_fsa_plan", fsaScopeId(successorScope)), yearEnd: { kind: "forfeiture" },
      submitEndExclusive: civilDate("2028-04-01"), law: { ...f.year.law!, planYearId: "2027", evidence: evidence("health_fsa_law", "2027") },
      members: [{ memberId: person, coverage: successorYear,
        evidence: evidence("health_fsa_member", [fsaScopeId(successorScope), person].map(encodeURIComponent).join("/")) }] };
    const successorRequest: FsaRequest = { ...f.at("2027-04-01"), plan: successorPlan,
      historyEvidence: evidence("health_fsa_complete_history", fsaScopeId(successorScope)) };
    const priorRequest = { ...f.at("2027-04-01"), receipts: claims, payroll: payrollHistory };
    const publishers = { plan: "employer", election: "employer", calendar: "employer", law: "law", yearEnd: "employer",
      carryoverLaw: "law", termination: "employer", enrollment: "employer", history: "plan-administrator", claims: "plan-administrator",
      paid: "medical-bank", reimbursed: "deposit-bank", payroll: "payroll", closeout: "plan-administrator", transfers: "plan-administrator" };
    const chain = { publisherId: "439-payroll-cash-closeout", chainId: "2026-2027" };
    const chainOwner = registerFsaYearChainOriginalProvider({ publisherId: chain.publisherId, publishers, read: query => {
      const prior = query.year === "prior";
      const raw = prior ? priorRequest : successorRequest;
      const { plan } = raw;
      const identity = prior ? scope : successorScope;
      const subject = fsaScopeId(identity);
      const bankFacts = prior ? originals.map(({ original, deposit }) => ({
        proofId: original.proofId, receiptId: original.medicalReceiptId, memberId: person, accountId: bank,
        ownerId: person, householdBank: false, amount: original.amount, original, deposit,
      })) : [];
      const values: FsaYearOriginalRoles = {
        plan: { instrumentFamily: plan.instrumentFamily, planEvidence: plan.planEvidence, planElectionLimit: plan.planElectionLimit,
          planEmployerLimit: plan.planEmployerLimit, uniformCoverage: plan.uniformCoverage,
          allocationPolicy: plan.allocationPolicy, submitEndExclusive: plan.submitEndExclusive },
        election: { annualElection: plan.annualElection, employerContribution: plan.employerContribution },
        calendar: evidence("health_fsa_calendar", subject), law: plan.law!, yearEnd: plan.yearEnd!,
        carryoverLaw: prior ? { planYearId: "2026", planCap: money("100"), legalCap: money("150"),
          evidence: evidence("health_fsa_carryover_law", subject) } : null,
        termination: plan.termination!, enrollment: { coverage: plan.coverage, members: plan.members, enrolledAtStart: true },
        history: { through: raw.historyThrough, evidence: raw.historyEvidence }, claims: raw.receipts, payroll: raw.payroll,
        paid: bankFacts.map(({ original, deposit: _deposit, ...facts }) => ({ ...facts, bankEventId: original.expensePaymentId,
          paymentRef: original.expensePaymentId, payeeId: original.payeeId, occurredAt: original.paidAt })),
        reimbursed: bankFacts.map(({ original: _original, deposit, ...facts }, index) => ({ ...facts,
          bankEventId: deposit.paymentId, employerId: employer, occurredAt: deposit.settledAt, settlementId: `settlement:canonical-${index === 0 ? "first" : "second"}` })),
        transfers: { proposedTransferId: "canonical-transfer", openingTransfer: null, competing: [] }, closeout: null,
      };
      return { version: "fsa-year-original-inventory/v1", complete: true, query, scope: identity, period: plan.period,
        roles: Object.fromEntries((Object.keys(values) as FsaYearOriginalRole[]).map(role => [role, [{
          publisherId: publishers[role], scope: identity, period: plan.period, sourceId: `${subject}:${role}`,
          revisionId: "1", version: "synthetic/v1", replaces: null, publishedAt: closeAt, knownAt: closeAt,
          effectiveAt: closeAt, originalContent: `synthetic original ${role}`, status: "published", value: values[role],
        }]])) as FsaYearOriginalInventory["roles"] };
    } });
    const closeout = chainOwner.closeoutInputs(chain, f.context, civilDate("2027-04-01"));
    if (!closeout) throw new Error("Missing independently sourced closeout");
    const beforeClose = canonicalSerialize(state.identities.postedTransactionIds);
    const close = commit({ ...stamp("close", closeAt), kind: "close", closeout,
      transferEvidence: evidence("health_fsa_finalized_carryover", "canonical-transfer") });
    expect(close.effect).toMatchObject({ kind: "close", transfer: { amount: money("100") }, forfeiture: money("80") });
    const transfer = authoritativeFsaOpeningTransfer(state, "canonical-transfer")!;
    expect(commit({ ...stamp("successor", closeAt), kind: "open",
      request: { ...successorRequest, priorCarryover: transfer } }, successorScope).balance.priorRemaining).toEqual(money("100"));
    expect(state.accounts[bank]!.cash).toEqual(money("1350"));
    expect(canonicalSerialize(state.identities.postedTransactionIds)).toBe(beforeClose);
    expect(state.positions[position]!.carryingValue).toEqual(money("100"));
    const delta = authoritativeCheckpointDelta(state, opening, (a, b) => canonicalSerialize(a) === canonicalSerialize(b));
    for (const restored of [createAuthoritativeState(state), restoreAuthoritativeCheckpointDelta(opening, delta)]) {
      expect(authoritativeFsaRestrictedPlan(restored, successorScope)?.balance.priorRemaining).toEqual(money("100"));
      expect(canonicalSerialize(restored)).toBe(canonicalSerialize(state));
    }
    const clone = cloneAuthoritativeState(state);
    const repeated = qualifyFsaCashSource(originals[0]!, f.context);
    expect(applyD2SettlementAtomically(clone, repeated, f.context).status).toBe("already_committed");
    expect(canonicalSerialize(clone)).toBe(canonicalSerialize(state));
  });
});
