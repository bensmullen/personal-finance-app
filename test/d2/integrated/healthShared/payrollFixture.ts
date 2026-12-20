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
import { qualifyHouseholdPayrollHealth, registerHouseholdPayrollHealthProvider,
  type HouseholdPayrollHealthOriginal } from "../../../../src/simulation/d2/health/premiums/payrollBinding/index.js";
import { compactFsaCatalogDigest, compactFsaOriginalDigest, compactFsaPrefix, fsaPayrollExpenseId, fsaRestrictedOriginalDigest,
  registerCompactFsaRestrictedPublisher, registerFsaRestrictedOriginalPublisher,
  type CompactFsaOriginal, type CompactFsaPrefix, type CompactFsaRestrictedPublisher, type FsaRestrictedOriginal } from "../../../../src/simulation/d2/integration/healthShared/originals.js";
import type { FsaEventReference } from "../../../../src/simulation/d2/integration/healthShared/contracts.js";
import { registerFsaCashSourceProvider, type FsaCashSource } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { originalRegistration, originalTransaction, qualifyFsaCashOriginal, qualifyFsaCashSource } from "../../../../src/simulation/d2/integration/fsaCash/source.js";
import { registerFsaYearChainOriginalProvider, type FsaYearOriginal, type FsaYearOriginalRole,
  type FsaYearOriginalRoles } from "../../../../src/simulation/d2/health/fsa/yearChain/originalBinding/index.js";
import { registerHouseholdBankOriginalProvider, type HouseholdBankOriginalInventory } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import type { PortableModelEnvelope } from "../../../../src/model/modelVersion.js";
import { householdWageOriginalDigest, registerHouseholdWageOriginalProvider,
  type HouseholdWageOriginal, type HouseholdWageSourceRef } from "../../../../src/simulation/d2/integration/householdWages/index.js";
import { compileHouseholdKernel, replayHouseholdForecastWindow, runHouseholdForecastSummary, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { payrollContributionCandidate, type PayrollContributionAllocation } from "../../../../src/simulation/payrollContributions.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { captureSourceData, immutableConfiguration } from "../../../../src/simulation/r3/compiledHousehold.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { cashComparison, inspectMonthlyMoney } from "../../../../src/application/monthlyMoney.js";
import { createHouseholdTaxParticipant, taxBalanceIds } from "../../../../src/simulation/tax/participant.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money, Quantity, Rate, rateConvention, Ratio, SHARE, USD, Unit } from "../../../../src/values/index.js";
import { employee, evidence, grant, window, request } from "../../health/fsa/payrollBinding/fixtures.js";
import { bank, coverage, household, payroll, person, scenario } from "../../health/premiums/payrollBinding/fixtures.js";
import { taxRule } from "../../../fixtures/t1aTaxRules.js";
import { provenance, source as medicalSource } from "../fsaCash/scenario.js";
import { createGoldenHouseholdExampleDraft, type JsonObject } from "../../../../src/application/personalMvp.js";
import { authorPayrollContributionPlan } from "../../../../src/application/compiler/payrollAuthoring.js";
import { authorPayrollWithholding } from "../../../../src/application/compiler/payrollWithholding.js";
import { compileHouseholdKernelForRun, createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { modeledPayrollKey, withoutModeledPayroll } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { fsaCashInventoryDigest, registerFsaCashRunPublisher, type FsaCashInventory } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { federal2026TaxCatalog } from "../../../../src/rules/tax/lawCatalog.js";
import { utcMonthlyPeriods } from "../../../../src/time/index.js";

export const id = (n: number) => `43910000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const start = instant("2026-01-01T00:00:00.000Z");
export const payday = instant("2026-01-15T17:00:00.000Z");
export const period = { start, end: instant("2026-02-01T00:00:00.000Z") };
export const known = instant("2025-12-01T00:00:00.000Z");
export const jurisdiction = "US:FEDERAL";
export const employer = "synthetic-c1-c3-employer";
export const scope: FsaIdentity = { householdId: household, personId: person, employerId: employer, planId: "health-fsa", planYearId: "2026" };
export const scopeKey = fsaScopeId(scope);
export const gross = money("2000");
export const retirement = domainId("account", id(3));
export const position = domainId("position", id(4));
export const incomeId = domainId("income", id(5));
export const expenseId = domainId("expense", id(6));
export const payable = domainId("liability", id(7));
export const recurrence = domainId("primitive-instance", id(8));
export const credit = taxBalanceIds(jurisdiction, "2026");
export const transactionId = accountingTransactionId(`tx:recognition:income:${incomeId}:${payday}`);
export const successorScope = { ...scope, planYearId: "2027" };
export const successorYear = { start: civilDate("2027-01-01"), endExclusive: civilDate("2028-01-01") };
export const closeAt = instant("2027-04-01T18:00:00.000Z");
export const medicalOriginals = new Map<string, FsaCashSource>();
export const medicalReadMeters = new Map<string, (source: FsaCashSource) => void>();
registerFsaCashSourceProvider({ lookup: id => {
  const source = medicalOriginals.get(id);
  if (source) medicalReadMeters.get(id)?.(source);
  return source;
} });

export function fixture(key: string, ownBank: boolean, options: {
  readonly missingLaw?: boolean; readonly missingFunding?: boolean; readonly highFsa?: boolean; readonly zeroFsa?: boolean;
  readonly incomeContributionExclusion?: string;
  readonly lifecycle?: boolean;
  readonly extendedLifecycle?: boolean;
  readonly noPremium?: boolean;
  readonly noWithholding?: boolean;
  readonly zeroNet?: boolean;
  readonly invalidSigned?: "missing_original" | "different_original" | "missing_final" | "different_final";
  readonly measureSourceWork?: boolean;
  readonly captureCompact?: boolean;
  readonly forwardMonths?: number;
  readonly omitForwardGrantFromSelection?: boolean;
} = {}) {
  const forward = options.forwardMonths === undefined ? undefined : forwardModel(options.forwardMonths);
  // The forward cohort has an actual paycheck at the observation/opening instant.
  const payday = forward ? start : instant("2026-01-15T17:00:00.000Z");
  const payDate = civilDate(payday.slice(0, 10));
  const transactionId = accountingTransactionId(`tx:recognition:income:${incomeId}:${payday}`);
  const cutoff = forward ? start : options.extendedLifecycle ? instant("2028-04-01T23:59:59.999Z") :
    options.lifecycle ? instant("2027-04-01T23:59:59.999Z") : instant("2026-01-31T23:59:59.999Z");
  const receivingOwner = ownBank ? person : household;
  const rule = forward ? federal2026TaxCatalog.find(row => row.filingStatus === "single")! : taxRule(1, { jurisdiction, effectiveFrom: start, effectiveUntil: instant("2027-01-01T00:00:00.000Z"),
    income: { ...taxRule().income!, standardDeduction: money("0") },
    payroll: [{ key: "synthetic-payroll", rate: Ratio.parse("0.1"), basis: "per_employee", threshold: money("0") }] });
  const runContext = forward?.context ?? createRunContext({ simulationStart: start, simulationEnd: period.end, asOf: cutoff, dataCutoff: cutoff,
    runId: runId(id(1)), scenarioId: scenarioId(id(2)), baseCurrency: USD });
  const occurrenceId = generatedOccurrenceKey({ scenarioId: runContext.scenarioId, primitiveInstanceId: forward?.stream.primitiveIds.recurrence ?? recurrence,
    scheduledAt: payday, semanticEffectType: "income-recognition", economicTargetId: incomeId });
  const context = { runId: runContext.runId, eventId: transactionId, eventAt: payday, asOf: cutoff, dataCutoff: cutoff,
    householdId: household, personId: person, bankAccountId: bank, direction: "credit" as const };
  const employmentId = `job:${employer}`;
  const plan = coverage("synthetic-premium", "2026-01-01", "2026-02-01", payDate, employer);
  const premiumPlan = { ...plan, ...(forward ? { memberIds: [person], eligibility: plan.eligibility.filter(row => row.memberId === person) } : {}),
    quote: { ...plan.quote, gross: money("1000"), member: money("300"), employer: money("700") } };
  const raw = payroll(premiumPlan, payday);
  const election = { ...raw.facts.withholding[0]!.election, incomeId,
    calculation: { kind: "fixed" as const, amount: money("150") } };
  const withholding = forward ? forward.stream.payrollWithholding! : options.noWithholding ? [] : [election];
  const withheld = money(options.noWithholding ? "0" : "150");
  const originalNet = gross.minus(money("100")).minus(withheld).minus(money(options.noPremium ? "0" : "300"));
  const fsaAmount = options.zeroNet ? originalNet : money(options.highFsa ? "1450.01" : options.zeroFsa ? "0" : "100");
  const allocation: PayrollContributionAllocation = forward?.stream.payrollContributions?.[0] ?? {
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
    ...withholding.map(e => calculationTraceRef(calculationTraceId(`payroll:withholding:${e.id}:income:${incomeId}:owner:${person}:employer:${employer}:occurrence:${occurrenceId}:year:2026:jurisdiction:${jurisdiction}:provenance:${e.provenance}`))),
  ];
  const tx = { id: transactionId, date: payday, type: "payroll_income", traceRefs };
  const cash = (amount: ReturnType<typeof money>) => createAccountingLeg({ type: "cash", posting: "debit", accountId: bank, amount, cashFlowClass: "operating" });
  const income = createAccountingLeg({ type: "income", posting: "credit", amount: gross });
  const assets = [
    createAccountingLeg({ type: "asset", posting: "debit", entityId: position, amount: money("100"), quantity: Quantity.parse("1", SHARE) }),
    ...(options.noWithholding ? [] : [createAccountingLeg({ type: "asset", posting: "debit", entityId: credit.creditPositionId, amount: money("150"),
      quantity: Quantity.parse("150", Unit.of("usd_tax_credit")) })]),
  ];
  const premium = createAccountingLeg({ type: "expense", posting: "debit", entityId: expenseId, amount: money("300") });
  const deductions = options.noPremium ? assets : [...assets, premium];
  const noFsa = createAccountingTransaction({ ...tx, legs: [...deductions, cash(originalNet), income] });
  const template = employee("employee-1", payDate);
  if (template.row.funding.kind !== "employee") throw new Error("Expected employee fixture");
  const journal = forward ? { ...template.row.funding.paycheck.journal, publishedAt: payday, knownAt: payday }
    : template.row.funding.paycheck.journal;
  const fsaExpense = createAccountingLeg({ type: "expense", posting: "debit",
    entityId: fsaPayrollExpenseId(scope, template.row.claimId), amount: fsaAmount });
  const finalNet = originalNet.minus(fsaAmount);
  // The over-capacity case cannot have a valid independently signed final.
  const final = options.highFsa || options.zeroFsa ? noFsa : createAccountingTransaction({ ...tx,
    legs: [...deductions, fsaExpense, ...(finalNet.isPositive() ? [cash(finalNet)] : []), income] });
  const inventory = {
    contributions: [{ id: `${transactionId}:${allocation.id}`, character: "traditional_401k" as const, amount: money("100") }],
    withholding: withholding.map(election => ({ election, amount: withheld })),
  };
  const bases = raw.bases.slice(0, 2).map(base => ({ ...base, ruleId: rule.id, ruleVersion: rule.version,
    before: money(base.regime === "income" ? "1900" : "2000"), exclusion: money("300"),
    after: money(base.regime === "income" ? "1600" : "1700") }));
  const premiumRequest = forward ? { ...scenario([premiumPlan]).request, memberIds: [person],
    period: { start: civilDate("2026-01-01"), endExclusive: civilDate(runContext.simulationEnd.slice(0, 10)) } } : scenario([premiumPlan]).request;
  let revoked = false;
  let premiumAmendment: Partial<HouseholdPayrollHealthOriginal> | undefined;
  let bankChange: "revoked" | "wrong_direction" | "wrong_owner" | undefined;
  const producerReads = { healthReads: 0, bankReads: 0, wageReads: 0, selectionReads: 0, frontierReads: 0,
    bankOriginalBytes: 0, selectionOriginalBytes: 0, frontierOriginalBytes: 0 };
  const health = { revisionId: "1", status: "active" as const, expenseId, transaction: noFsa, legalBases: bases,
    premiumRequest, event: context,
    payroll: { ...raw.facts, ...inventory, bankOwnerId: receivingOwner, gross,
      source: { ...raw.facts.source, incomeId, transactionId, occurrenceId,
        ...(forward ? { publishedAt: payday, knownAt: payday } : {}) },
      election: { ...raw.facts.election, incomeId }, requiredBases: bases,
      transaction: createAccountingTransaction({ ...tx, legs: [...assets, cash(gross.minus(money("100")).minus(withheld)), income] }) },
  };
  const healthSource = options.noPremium ? undefined : {
    version: "household-payroll-health-source/v1" as const, publisherId: `${key}:premium`, sourceId: health.payroll.source.sourceId,
  };
  const qualifiedPremium = healthSource === undefined ? undefined : (() => {
    registerHouseholdPayrollHealthProvider({ publisherId: healthSource.publisherId, readActiveOriginal: query => {
      producerReads.healthReads++;
      return !revoked && query.sourceId === healthSource.sourceId ? { context: query.context, completeThrough: query.context.dataCutoff,
        original: premiumAmendment === undefined ? health : { ...health, ...premiumAmendment } } : undefined;
    } });
    return qualifyHouseholdPayrollHealth(healthSource, context);
  })();
  const bankPublisher = `${key}:bank`;
  const publication = { revisionId: "1", status: "active" as const, publishedAt: known, knownAt: known, effectiveFrom: start, effectiveUntil: period.end };
  registerHouseholdBankOriginalProvider({ publisherId: bankPublisher, readOriginals: query => {
    producerReads.bankReads++;
    if (query.sourceId !== "paycheck") return undefined;
    const result: HouseholdBankOriginalInventory = { version: "household-bank-original-inventory/v1", publisherId: bankPublisher, query, checkedAt: query.context.asOf,
      completeThrough: query.context.dataCutoff, completeness: "complete" as const, originals: [
        { ...publication, kind: "account", sourceId: "account", bankAccountId: bank, accountKind: "checking",
          owner: bankChange === "wrong_owner" ? { kind: "person", id: domainId("person", id(99)) }
            : ownBank ? { kind: "person", id: person } : { kind: "household", id: household } },
        { ...publication, kind: "household", sourceId: "household", householdId: household },
        { ...publication, kind: "membership", sourceId: "membership", householdId: household, personId: person },
        { ...publication, status: bankChange === "revoked" ? "revoked" : "active", kind: "permission", sourceId: "credit",
          householdId: household, personId: person, bankAccountId: bank, direction: bankChange === "wrong_direction" ? "debit" : "credit" },
      ] };
    producerReads.bankOriginalBytes = Buffer.byteLength(canonicalSerialize(result.originals));
    return result;
  } });
  const fsaBases = bases.map(b => {
    const before = options.noPremium ? b.before : b.after;
    const exclusion = b.regime === "income" ? fsaAmount : money("0");
    return { ...b, before, exclusion, after: before.minus(exclusion), legalPlanSourceId: `fsa:${b.regime}`,
    legalPlanSourceVersion: "synthetic/v1", publishedAt: known, knownAt: known,
    effectiveFrom: window("law").effectiveFrom, effectiveUntil: window("law").effectiveUntil };
  });

// Fixed synthetic employer account and compensation contract, independently
// constructed in the parent and child. The compiler supplies only the stable
// application occurrence/primitive identities for this authored fixture.
function forwardModel(months: number) {
  const original = createGoldenHouseholdExampleDraft();
  const rows = (collection: string) => original.objects[collection] as readonly JsonObject[];
  const golden = { household: "90000000-0000-4000-8000-000000000002", person: "90000000-0000-4000-8000-000000000003",
    bank: "90000000-0000-4000-8000-000000000004", income: "90000000-0000-4000-8000-000000000005",
    retirement: "90000000-0000-4000-8000-000000000014" };
  const model = { ...original, objects: { ...original.objects,
    Household: [{ ...rows("Household")[0], household_id: household, members: [person] }],
    Person: [{ ...rows("Person")[0], person_id: person, household_id: household }],
    Account: [{ ...rows("Account").find(row => row.account_id === golden.bank), account_id: bank, owner_id: person, opening_balance: "0" },
      { ...rows("Account").find(row => row.account_id === golden.retirement), account_id: retirement, owner_id: person, opening_date: "2026-01-01" }],
    Income: [{ ...rows("Income")[0], income_id: incomeId, owner_id: person, source: employer, income_type: "salary", amount: "2000",
      start_date: "2026-01-01", end_date: "2026-01-31", growth_model_id: null, related_event_id: null }],
    Investment: [{ ...rows("Investment")[0], investment_id: position, owner_id: person, account_id: retirement,
      quantity: "1", price: "100", market_value: "100", return_model_id: null }],
    Expense: [], Asset: [], Liability: [], Assumption: [], PrimitiveInstance: [], Event: [],
    Scenario: [{ ...rows("Scenario")[0], scenario_id: id(2), assumption_ids: [], event_ids: [] }],
  } };
  const authored = authorPayrollWithholding(authorPayrollContributionPlan(model, { primitiveId: id(41), investmentId: position,
    incomeId, priority: 1, character: "traditional_401k", calculation: { kind: "fixed", amount: "100" }, planKey: "synthetic",
    vestedFraction: "1", excessPolicy: "reject", facts: { taxYear: 2026, ageAtYearEnd: 36, eligiblePlanCompensation: "100000" } }),
  { id: id(42), incomeId, ownerId: person, employerId: employer, depositAccountId: bank, jurisdiction,
    effectiveDate: "2026-01-01", provenance: "independent synthetic employer election", userConfirmed: true, calculation: { kind: "fixed", amount: "150" } });
  const simulationEnd = utcMonthlyPeriods(start, months).at(-1)!.end;
  const context = createRunContext({ runId: runId(id(1)), scenarioId: scenarioId(id(2)), asOf: start, dataCutoff: start,
    simulationStart: start, simulationEnd, baseCurrency: USD });
  const configuration = { baseCurrency: "USD", asOf: "2026-01-01", dataCutoff: "2026-01-01", simulationStart: "2026-01-01",
    simulationEnd: simulationEnd.slice(0, 10), selectedRootScenarioId: context.scenarioId, cashFlowExecutionAccountId: bank,
    sameInstantCashFlowOrder: "income_before_expense" as const, investmentExecutionOwnerId: person, investmentTransferInstructions: [],
    investmentPurchaseInstructions: [], liabilityExecutionOwnerId: person, liabilityExecutionProfiles: [], retirementBindings: [] };
  const request = createHouseholdForecastRequest(configuration, context.runId);
  const compiled = compileHouseholdKernelForRun(authored, request.compiler, context);
  if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
  return { model: authored, context, configuration, stream: withoutModeledPayroll(compiled.value.kernel.executable.cashFlowInput!.incomes[0]!) };
}
  const row: FsaOriginalContribution = { ...template.row, effectiveAt: payday, election: { ...template.row.election, scope, memberId: person,
    annualEmployee: money(options.highFsa || options.zeroNet ? "2000" : options.lifecycle || forward ? "975" : "1000"),
    annualEmployer: money(options.lifecycle || forward ? "25" : "0") },
    contribution: { ...template.row.contribution, ...scope, sourceAccountId: incomeId,
      amount: fsaAmount },
    funding: { kind: "employee", paycheck: { ...template.row.funding.paycheck, incomeId, transactionId, occurrenceId,
      ownerId: person, householdId: household, employerId: employer, employmentId,
      dueAt: payday, periodStart: start, periodEnd: period.end, gross, netCash: originalNet, signedJournalDigest: fsaPayrollDigest(noFsa),
      journal,
      bank: { ...template.row.funding.paycheck.bank, ownerId: receivingOwner, householdId: household,
        ...(ownBank ? {} : { householdRoute: { publisherId: bankPublisher, sourceId: "paycheck" } }) },
      contributions: inventory.contributions.map(c => ({ ...c, positionId: position })), withholding: inventory.withholding,
      premiumInventory: { version: "fsa-paycheck-premium-inventory/v1",
        deduction: qualifiedPremium === undefined ? null :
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
  if (!year.planEvidence || !year.law) throw new Error("Expected independently sourced plan and law");
  const open: FsaRestrictedOriginal = { ...publication, eventId: "open", effectiveAt: start, kind: "open", request: at("2026-01-01") };
  const event: FsaRestrictedOriginal = { ...publication, ...(forward ? { publishedAt: payday, knownAt: payday } : {}),
    eventId: "salary", effectiveAt: payday, kind: "payroll",
    contributionId: row.contribution.contributionId, request: { ref: window("payroll-request"), planRef: window(year.planEvidence.ruleSnapshotId),
      lawRef: window(year.law.evidence.ruleSnapshotId), request: { ...at(payDate), payroll: [row.contribution] } },
    contributions: [row], journals: options.invalidSigned === "missing_original" ? [] : [{
      ref: journal,
      transaction: options.invalidSigned === "different_original" ? final : noFsa,
    }], final: options.invalidSigned === "missing_final" ? null : options.invalidSigned === "different_final" ? noFsa : final, wageBases: fsaBases };
  const publisherId = `${key}:fsa`;
  const grantDocument: FsaRestrictedOriginal | undefined = forward ? ((): FsaRestrictedOriginal => {
    const rawGrant = grant("forward-employer-grant", "25");
    if (rawGrant.funding.kind !== "employer_grant") throw new Error("Expected employer grant original");
    const grantRow: FsaOriginalContribution = { ...rawGrant, effectiveAt: start, election: row.election,
      contribution: { ...rawGrant.contribution, ...scope, effectiveAt: payDate },
      funding: { ...rawGrant.funding, employerId: employer, fundingOwnerId: employer } };
    return { kind: "payroll", eventId: "employer-grant", revisionId: "1", status: "active",
      effectiveAt: start, publishedAt: start, knownAt: start, contributionId: grantRow.contribution.contributionId,
      request: { ...event.request, request: { ...at(payDate), payroll: [grantRow.contribution] } },
      contributions: [grantRow], journals: [], final: null, wageBases: [] };
  })() : undefined;
  const documents = new Map([[open.eventId, open], [event.eventId, event]] as [string, FsaRestrictedOriginal][]);
  let reads = 0;
  let unavailableAt = Number.POSITIVE_INFINITY;
  const work = { reads: 0, payrollRows: 0, receiptRows: 0, rawBytes: 0 };
  const uniqueOriginals = new Map<string, number>();
  const indexWork: Record<string, number> = {};
  const meter = (counts: Readonly<Record<string, number>>) => {
    for (const [name, count] of Object.entries(counts)) indexWork[name] = (indexWork[name] ?? 0) + count;
  };
  const compactDocuments = new Map<string, CompactFsaOriginal>();
  const activeFrontiers = new Map<string, NonNullable<ReturnType<CompactFsaRestrictedPublisher["readFrontier"]>>>();
  const publishedPrefixes = new Map<string, CompactFsaPrefix>();
  let compactHead: CompactFsaOriginal["predecessor"] = null;
  let activeHead: CompactFsaPrefix | null = null;
  const catalogId = "plan-year", catalogDigest = compactFsaCatalogDigest(year);
  // Forward publishers return immutable publications. Count their exact
  // canonical bytes for every read without reserializing the same source just
  // to collect metrics. Actual evaluator reads and digest checks are unchanged.
  const catalogPlan = forward ? captureSourceData(year) : year;
  const catalogBytes = Buffer.byteLength(canonicalSerialize(catalogPlan));
  const measuredEvents = new WeakMap<CompactFsaOriginal, { bytes: number; digest: string }>();
  const measuredFrontiers = new WeakMap<object, number>();
  const preparePublication = (event: CompactFsaOriginal): CompactFsaOriginal => {
    if (!forward && !options.captureCompact) return event;
    const published = captureSourceData(event);
    measuredEvents.set(published, { bytes: Buffer.byteLength(canonicalSerialize(published)), digest: compactFsaOriginalDigest(published) });
    return published;
  };
  const putFrontier = (id: string, frontier: NonNullable<ReturnType<CompactFsaRestrictedPublisher["readFrontier"]>>) => {
    const published = forward ? immutableConfiguration(frontier) : frontier;
    if (forward) measuredFrontiers.set(published, Buffer.byteLength(canonicalSerialize(published)));
    activeFrontiers.set(id, published);
  };
  const publishCompact = (doc: FsaRestrictedOriginal, paidAt: typeof payday | null = null) => {
    if (doc.kind === "close") throw new Error("Adjacent-year compact closeout is unavailable");
    const { plan: _plan, ...local } = doc.kind === "payroll" ? doc.request.request : doc.request;
    const original: CompactFsaOriginal["original"] = doc.kind === "payroll"
      ? { ...doc, request: { ...doc.request, request: local } } : { ...doc, request: local };
    const published = preparePublication({ catalogId, catalogDigest, predecessor: compactHead, original, paidAt });
    const complete = activeFrontiers.size === compactDocuments.size;
    compactDocuments.set(doc.eventId, published);
    const prefix = compactFsaPrefix(publisherId, scope, published, compactHead);
    if (complete && doc.status === "active") {
      const activePrefix = compactFsaPrefix(publisherId, scope, published, activeHead);
      putFrontier(doc.eventId, { completeThrough: cutoff, prefix: activePrefix, predecessor: activeHead,
        eventDigest: compactFsaOriginalDigest(published) });
      activeHead = activePrefix;
    }
    publishedPrefixes.set(doc.eventId, prefix);
    compactHead = prefix;
  };
  // The fixture publisher owns the active ordered inventory. Rebuild on a
  // source revision (including same-revision edits), independently of the
  // original declared predecessor or previously issued reference. Reads stay
  // bounded; production append publication above builds one link per event.
  const reviseCompact = (eventId: string, event: CompactFsaOriginal) => {
    compactDocuments.set(eventId, preparePublication(event));
    activeFrontiers.clear();
    let predecessor: CompactFsaPrefix | null = null;
    for (const [id, active] of compactDocuments) {
      if (active.original.status !== "active") break;
      const prefix = compactFsaPrefix(publisherId, scope, active, predecessor);
      putFrontier(id, { completeThrough: cutoff, prefix, predecessor,
        eventDigest: compactFsaOriginalDigest(active) });
      predecessor = prefix;
    }
    activeHead = predecessor;
  };
  const withdrawCompact = (eventId: string) => {
    const event = compactDocuments.get(eventId)!;
    reviseCompact(eventId, { ...event, original: { ...event.original, status: "withdrawn" } });
  };
  if (options.measureSourceWork) {
    publishCompact(open);
    if (grantDocument) publishCompact(grantDocument);
    publishCompact(event);
    registerCompactFsaRestrictedPublisher({ publisherId, readFrontier: query => {
      work.reads++;
      const frontier = activeFrontiers.get(query.eventId);
      if (!frontier || query.context.dataCutoff !== cutoff || fsaScopeId(query.scope) !== scopeKey) return undefined;
      work.rawBytes += measuredFrontiers.get(frontier) ?? Buffer.byteLength(canonicalSerialize(frontier));
      return frontier;
    }, readCatalog: query => {
      work.reads++;
      work.rawBytes += forward ? catalogBytes : Buffer.byteLength(canonicalSerialize(year));
      return query.catalogId === catalogId && query.context.dataCutoff === cutoff && fsaScopeId(query.scope) === scopeKey
        ? { completeThrough: cutoff, plan: catalogPlan } : undefined;
    }, readEvent: query => {
      const event = compactDocuments.get(query.eventId);
      if (!event || query.context.dataCutoff !== cutoff || fsaScopeId(query.scope) !== scopeKey) return undefined;
      const raw = event.original.kind === "close" ? event.original.closeout.inputs.prior
        : event.original.kind === "payroll" ? event.original.request.request : event.original.request;
      const measurement = measuredEvents.get(event);
      const bytes = measurement?.bytes ?? Buffer.byteLength(canonicalSerialize(event));
      work.reads++;
      work.payrollRows += raw.payroll.length;
      work.receiptRows += raw.receipts.length;
      work.rawBytes += bytes;
      uniqueOriginals.set(measurement?.digest ?? compactFsaOriginalDigest(event), bytes);
      return { completeThrough: cutoff, event };
    } });
  } else registerFsaRestrictedOriginalPublisher({ publisherId, readActive: query => {
    if (query.eventId === "salary" && ++reads >= unavailableAt) return undefined;
    const original = documents.get(query.eventId);
    if (original && options.measureSourceWork) {
      const raw = original.kind === "close" ? original.closeout.inputs.prior : original.kind === "payroll" ? original.request.request : original.request;
      const bytes = Buffer.byteLength(canonicalSerialize(original));
      work.reads++;
      work.payrollRows += raw.payroll.length;
      work.receiptRows += raw.receipts.length;
      work.rawBytes += bytes;
      uniqueOriginals.set(fsaRestrictedOriginalDigest(original), bytes);
    }
    return original && { completeThrough: query.context.dataCutoff, original };
  } });
  const ref = (doc: FsaRestrictedOriginal): FsaEventReference => ({ version: options.measureSourceWork ? "fsa-restricted-original/v2" : "fsa-restricted-original/v1",
    publisherId, scope, eventId: doc.eventId, digest: options.measureSourceWork
      ? publishedPrefixes.get(doc.eventId)!.digest : fsaRestrictedOriginalDigest(doc) });
  const fsa = ref(event);
  const stream = forward?.stream ?? { id: incomeId, ownerId: person, depositAccountId: bank, baseMonthlyAmount: gross, start, end: period.end,
    recurrence: { kind: "utc_monthly", anchor: payday, invalidDayPolicy: "skip" } as const, growthBaseAt: payday,
    growthRate: Rate.fromDecimal("0", rateConvention.effectiveAnnual()), primitiveIds: { recurrence, growth: domainId("primitive-instance", id(9)) },
    payrollContributions: [allocation], payrollWithholding: withholding, payrollTaxCreditAccountId: bank };
  const premiumSource = healthSource === undefined ? {} : { health: healthSource };
  const wage: HouseholdWageOriginal = { ...publication, ...(forward ? { publishedAt: payday, knownAt: payday, effectiveFrom: known } : {}),
    ...premiumSource, fsa, stream, gross, transaction: final, occurrenceId, incomeId,
    sourceId: "wage", bankAccountId: bank, householdId: household, personId: person, employerId: employer,
    employmentId, period };
  const wagePublisher = `${key}:wage`;
  let wageAmendment: Partial<HouseholdWageOriginal> | undefined;
  registerHouseholdWageOriginalProvider({ publisherId: wagePublisher, readOriginals: query => {
    producerReads.wageReads++;
    return query.sourceId === "wage" ? { version: "household-wage-inventory/v1", publisherId: wagePublisher, sourceId: "wage", context: query.context,
      checkedAt: query.context.asOf, completeThrough: query.context.dataCutoff, completeness: "complete", originals: [{ ...wage, ...wageAmendment }] } : undefined;
  } });
  const source: HouseholdWageSourceRef = { version: "household-wage-source/v1", ...premiumSource, fsa,
    bank: { publisherId: bankPublisher, sourceId: "paycheck" }, original: { version: "household-economic-original/v1",
      family: "wage", publisherId: wagePublisher, sourceId: "wage", revisionId: wage.revisionId, digest: householdWageOriginalDigest(wage) } };
  const initial = createAuthoritativeState({ accounts: {
    [bank]: { id: bank, ownerId: receivingOwner, kind: "checking", cash: money("0") },
    [retirement]: { id: retirement, ownerId: person, kind: "retirement", cash: money("0") } },
    positions: { [position]: { id: position, accountId: retirement, quantity: Quantity.parse("0", SHARE), price: money("100"), carryingValue: money("0") } },
    liabilities: { [payable]: { id: payable, balance: money("0") } },
  });
  const opening = options.measureSourceWork ? createIndexedExecutionState(initial, meter) : initial;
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
  const configured = forward && qualifiedPremium && grantDocument ? (() => {
    const policy = { insurance_id: id(40), insurance_type: "health", policy_family: "health_insurance", owner_id: person,
      insured_person_id: person, premium: "300", premium_frequency: "monthly", start_date: premiumPlan.start,
      end_date: premiumPlan.endExclusive, provider: premiumPlan.recipientId, policy_number: premiumPlan.planId };
    const model: PortableModelEnvelope = { ...forward.model, objects: { ...forward.model.objects, Insurance: [policy] } };
    const canonicalIncome = model.objects.Income?.[0];
    if (!canonicalIncome || typeof canonicalIncome !== "object" || !("income_id" in canonicalIncome) || canonicalIncome.income_id !== incomeId)
      throw new Error("Expected the authenticated canonical salary original");
    const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = runContext;
    const selection: FsaCashInventory = { status: "complete", sourceId: `${key}:selection`, revision: "1", sources: [],
      scope: { householdId: household, memberIds: [person], modelFingerprint: modeledPayrollKey(model),
        run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } },
      // Inventory order carries no precedence. The independent compact prefix does.
      stateEvents: [...(options.omitForwardGrantFromSelection ? [] : [{ reference: ref(grantDocument), at: start }]),
        { reference: ref(open), at: start }],
      memberSelections: [{ personId: person, status: "elected", plans: [scope] }],
      healthPremiums: { request: premiumRequest, policies: [{ policyId: policy.insurance_id, policyFingerprint: modeledPayrollKey(policy),
        coverageId: premiumPlan.id, premiumBasis: "member", provider: policy.provider, policyNumber: policy.policy_number }], events: [], modeledSalaries: [],
        wages: [{ incomeId, incomeFingerprint: modeledPayrollKey(canonicalIncome), source,
          context: { eventId: transactionId, eventAt: payday, personId: person, bankAccountId: bank },
          premiumOperationId: qualifiedPremium.premiumProposal.operationId, premiumOriginal: qualifiedPremium.witness.original, representations: [] }] } };
    const digest = fsaCashInventoryDigest(selection);
    const frontier = { sourceId: selection.sourceId, revision: selection.revision, status: selection.status, scope: selection.scope, digest };
    const publishedSelection = immutableConfiguration(selection), publishedFrontier = immutableConfiguration(frontier);
    const selectionBytes = Buffer.byteLength(canonicalSerialize(publishedSelection));
    const frontierBytes = Buffer.byteLength(canonicalSerialize(publishedFrontier));
    registerFsaCashRunPublisher(key, { readInventory: sourceId => {
      producerReads.selectionReads++;
      producerReads.selectionOriginalBytes = selectionBytes;
      return sourceId === selection.sourceId ? publishedSelection : undefined;
    }, readFrontier: sourceId => {
      producerReads.frontierReads++;
      producerReads.frontierOriginalBytes = frontierBytes;
      return sourceId === selection.sourceId ? publishedFrontier : undefined;
    } });
    return { model, request: createHouseholdForecastRequest({ ...forward.configuration, fsaCashSource: { version: "health-cash-run-reference/v3",
      publisherId: key, sourceId: selection.sourceId, revision: selection.revision, digest } }, runId) };
  })() : undefined;
  return { opening, post, context, runContext, year, at, ref, documents, publishCompact, compactDocuments, withdrawCompact, reviseCompact, payrollEvent: event, grantDocument, row, configured,
    revokePremium: () => { revoked = true; },
    amendPremium: (amendment: Partial<HouseholdPayrollHealthOriginal>) => { premiumAmendment = amendment; },
    changeBank: (change: typeof bankChange) => { bankChange = change; },
    amendWage: (amendment: Partial<HouseholdWageOriginal>) => { wageAmendment = amendment; },
    producerWork: () => ({ ...producerReads, wageBytes: Buffer.byteLength(canonicalSerialize(wage)), healthBytes: Buffer.byteLength(canonicalSerialize(health)) }),
    forecast: (observer?: PerformanceObserver) => runHouseholdForecastSummary(forecastInput(), observer),
    detail: (observer?: PerformanceObserver) => runHouseholdKernel({ ...forecastInput(), resultTier: "detail" }, observer),
    reference: (observer?: PerformanceObserver) => {
      const { kernel, runContext } = forecastInput();
      return runReference({ compiled: kernel.executable, runContext }, observer);
    }, qualifiedPremium,
    withdrawAfter: (n: number) => { unavailableAt = reads + n; },
    indexWork, meter, sourceCounters: () => ({ ...work, ...producerReads }),
    sourceWork: () => ({ ...work, uniqueOriginals: uniqueOriginals.size,
      uniqueRawBytes: [...uniqueOriginals.values()].reduce((sum, size) => sum + size, options.measureSourceWork ? Buffer.byteLength(canonicalSerialize(year)) : 0) }) };
}
