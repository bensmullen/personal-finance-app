import { expect, it } from "vitest";
import { assertBalanced, createAccountingLeg, createAccountingTransaction } from "../../../../../src/accounting/index.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../../src/funding/index.js";
import { domainId } from "../../../../../src/identity/index.js";
import { applyFsaRestrictedStateEventAtomically, authoritativeFsaRestrictedPlan, createAuthoritativeState } from "../../../../../src/state/index.js";
import { fsaScopeId } from "../../../../../src/simulation/d2/health/fsa/index.js";
import { fsaPayrollDigest, type FsaOriginalContribution } from "../../../../../src/simulation/d2/health/fsa/payrollBinding/index.js";
import { qualifyHouseholdPayrollHealth, registerHouseholdPayrollHealthProvider, type HouseholdPayrollHealthOriginal }
  from "../../../../../src/simulation/d2/health/premiums/payrollBinding/index.js";
import { fsaPayrollExpenseId, fsaRestrictedOriginalDigest, registerFsaRestrictedOriginalPublisher, type FsaRestrictedOriginal }
  from "../../../../../src/simulation/d2/integration/healthShared/originals.js";
import { householdWageOriginalDigest, registerHouseholdWageOriginalProvider, type HouseholdWageOriginal }
  from "../../../../../src/simulation/d2/integration/householdWages/index.js";
import { compileHouseholdKernel, runCompiledHouseholdProjection, runHouseholdForecastSummary } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { createHouseholdTaxParticipant, taxBalanceIds } from "../../../../../src/simulation/tax/participant.js";
import type { PayrollWithholdingElection } from "../../../../../src/simulation/tax/contracts.js";
import { money, Ratio } from "../../../../../src/values/index.js";
import { employee, evidence, request, window } from "../../../health/fsa/payrollBinding/fixtures.js";
import { coverage as premiumCoverage, payroll as premiumPayroll } from "../../../health/premiums/payrollBinding/fixtures.js";
import { employerWage } from "../../../../fixtures/employerWage.js";
import { taxRule } from "../../../../fixtures/t1aTaxRules.js";
import { uuid } from "../../medicareBank/scenario.js";
import { at, date, family } from "./household.js";
import { scenario } from "./scenario.js";

const jurisdiction = "US:FEDERAL";
const year = "2026";
const taxIds = taxBalanceIds(jurisdiction, year);
const salaryId = uuid(8930);

function signedPayroll(key: string, mode: "normal" | "zero" | "one_cent" | "missing_wage_law" | "with_premium") {
  const f = scenario(key, uuid(8931), { treasury: false, ssa: false });
  const { runContext, periods } = f;
  const { executable } = f.compile();
  const period = periods[0]!;
  const employerId = "cedar-toolworks";
  const planScope = { householdId: family.household, personId: family.worker, employerId,
    planId: "cedar-toolworks-FSA", planYearId: year };
  const eligibility = fsaScopeId(planScope);
  const withholding: PayrollWithholdingElection = { id: uuid(8933), version: "payroll-withholding/v1",
    incomeId: salaryId, ownerId: family.worker, employerId, depositAccountId: family.checking,
    jurisdiction, start: period.start, provenance: "Signed Cedar employer election",
    userConfirmed: true, calculation: { kind: "fixed", amount: money("71.19") },
  };
  const signed = employerWage(runContext, { ...planScope, bankAccountId: family.checking, incomeId: salaryId,
    gross: "983.27", firstPayday: "2026-01-11", endDate: "2026-02-01", withholding }).originalAt(period);
  // The household's federal credit belongs on the same account used by the
  // pension and annual tax participant, irrespective of paycheck destination.
  const original = { ...signed, stream: { ...signed.stream, payrollTaxCreditAccountId: family.checking } };
  const exact = mode === "zero" ? "0" : "33.81";
  const expectedCash = mode === "zero" ? "912.08" : mode === "one_cent" ? "878.26" : mode === "with_premium" ? "761.29" : "878.27";
  const seed = employee("cedar-fsa-election", "2026-01-11", exact).row;
  if (seed.funding.kind !== "employee") throw new Error("Expected an original employee election");
  const template = request();
  const plan = { ...template.plan, ...planScope, annualElection: money("343.55"), employerContribution: money("0"),
    planEvidence: evidence("health_fsa_plan", eligibility), members: [{ memberId: family.worker, coverage: template.plan.coverage,
      evidence: evidence("health_fsa_member", [eligibility, family.worker].map(encodeURIComponent).join("/")) }],
  };
  const originalRequest = { ...template, plan, receipts: [], payroll: [],
    historyEvidence: evidence("health_fsa_complete_history", eligibility),
  };
  const rule = taxRule(89, { jurisdiction, filingStatus: "married_joint", effectiveFrom: at("2026-01-01"), effectiveUntil: at("2027-01-01"),
    income: { ...taxRule().income!, standardDeduction: money("0"), retirementBenefits: { pension: "gross_less_qualified_basis" } },
    payroll: [{ key: "cedar-payroll", rate: Ratio.parse("0.05"), basis: "per_employee", threshold: money("0") }],
  });
  const wageBaseFacts = (["income", "payroll"] as const).map(regime => ({
    jurisdiction, regime, ruleId: String(rule.id), evidence: window(`cedar-fsa-${regime}`),
  }));
  const paycheckBank = f.bank.route("cedar-paycheck", family.worker, family.checking, "credit");
  const employmentId = `job:${employerId}`;
  const premium = mode === "with_premium" ? (() => {
    const wage = original.transaction;
    const template = premiumCoverage("cedar-section-125", "2026-01-01", "2026-02-01", "2026-01-11", employerId);
    const covered = { ...template, householdId: family.household, memberIds: [family.worker],
      route: { kind: "pretax_payroll" as const, payerId: family.worker, sponsorId: employerId, employmentId, evidence: template.quote.source },
      eligibility: [{ memberId: family.worker, householdId: family.household, planId: template.planId, eligible: true, evidence: template.quote.source }],
      quote: { ...template.quote, gross: money("275"), employer: money("158.02"), member: money("116.98") },
    };
    const { facts, bases } = premiumPayroll(covered, wage.date);
    const binding = { ...facts.source, incomeId: salaryId, householdId: family.household, ownerId: family.worker,
      occurrenceId: original.occurrenceId, transactionId: wage.id, bankAccountId: family.checking };
    const expenseId = domainId("expense", uuid(8932));
    const transaction = createAccountingTransaction({ ...wage, legs: [
      ...wage.legs.filter(leg => leg.type === "asset"),
      createAccountingLeg({ type: "expense", posting: "debit", entityId: expenseId, amount: money("116.98") }),
      createAccountingLeg({ ...wage.legs.find(leg => leg.type === "cash")!, amount: money("795.10") }),
      ...wage.legs.filter(leg => leg.type === "income"),
    ] });
    const legalBases = bases.slice(0, 2).map(row => ({ ...row, ruleId: String(rule.id), ruleVersion: rule.version,
      before: money("983.27"), after: money("866.29"),
    }));
    const context = { runId: runContext.runId, asOf: runContext.asOf, dataCutoff: runContext.dataCutoff,
      eventId: wage.id, eventAt: wage.date, householdId: family.household, personId: family.worker,
      bankAccountId: family.checking, direction: "credit" as const,
    };
    const document: HouseholdPayrollHealthOriginal = { revisionId: "1", status: "active", expenseId, event: context,
      transaction, legalBases, premiumRequest: { householdId: family.household, memberIds: [family.worker],
        period: { start: covered.start, endExclusive: covered.endExclusive }, coordination: [], coverages: [covered] },
      payroll: { ...facts, source: binding, bankOwnerId: family.household, employmentId, transaction: wage, gross: money("983.27"),
        election: { ...facts.election, incomeId: salaryId, ownerId: family.worker },
        contributions: [], withholding: [{ election: withholding, amount: money("71.19") }], requiredBases: legalBases,
      },
    };
    const source = { version: "household-payroll-health-source/v1" as const,
      publisherId: `cedar-section-125:${key}`, sourceId: binding.sourceId };
    registerHouseholdPayrollHealthProvider({ publisherId: source.publisherId, readActiveOriginal: q =>
      q.sourceId === source.sourceId && q.context.runId === runContext.runId && q.context.eventId === wage.id
        ? { context: q.context, completeThrough: q.context.dataCutoff, original: document } : undefined,
    });
    const qualified = qualifyHouseholdPayrollHealth(source, context);
    return { source, transaction, expenseId, original: qualified.witness.original };
  })() : undefined;
  const noFsa = premium?.transaction ?? original.transaction;
  const employeeDocument: FsaOriginalContribution = { ...seed, effectiveAt: noFsa.date,
    contribution: { ...seed.contribution, ...planScope, sourceAccountId: salaryId },
    election: { ...seed.election, scope: planScope, memberId: family.worker, annualEmployee: money("343.55"), annualEmployer: money("0") },
    wageBases: { complete: mode !== "missing_wage_law", facts: wageBaseFacts, required: [jurisdiction] },
    funding: { kind: "employee", paycheck: { ...seed.funding.paycheck, incomeId: salaryId, employerId,
      employmentId, ownerId: family.worker, householdId: family.household, occurrenceId: original.occurrenceId,
      transactionId: noFsa.id, dueAt: noFsa.date, periodStart: period.start, periodEnd: period.end,
      gross: money("983.27"), netCash: money(premium ? "795.10" : "912.08"), signedJournalDigest: fsaPayrollDigest(noFsa),
      bank: { ...seed.funding.paycheck.bank, id: family.checking, ownerId: family.household,
        householdId: family.household, householdRoute: paycheckBank }, contributions: [],
      withholding: [{ election: withholding, amount: money("71.19") }],
      premiumInventory: { version: "fsa-paycheck-premium-inventory/v1", deduction: premium === undefined ? null
        : { expenseId: premium.expenseId, amount: money("116.98"), evidence: window("cedar-payroll-premium"), original: premium.original } },
    } },
  };
  const final = mode === "zero" ? noFsa : createAccountingTransaction({ ...noFsa, legs: [
    ...noFsa.legs.filter(leg => leg.type === "asset" || leg.type === "expense"),
    createAccountingLeg({ type: "expense", posting: "debit", entityId: fsaPayrollExpenseId(planScope, employeeDocument.claimId),
      amount: money(mode === "one_cent" ? "33.82" : "33.81") }),
    createAccountingLeg({ ...noFsa.legs.find(leg => leg.type === "cash")!, amount: money(expectedCash) }),
    ...noFsa.legs.filter(leg => leg.type === "income"),
  ] });
  const stamp = { status: "active" as const, revisionId: "1", publishedAt: at("2025-12-13"), knownAt: at("2025-12-13") };
  const opening: FsaRestrictedOriginal = { ...stamp, kind: "open", eventId: "cedar-payroll-opening",
    effectiveAt: period.start, request: { ...originalRequest, evaluatedAt: date("2026-01-01"), historyThrough: date("2026-01-01") } };
  const reduction: FsaRestrictedOriginal = { ...stamp, kind: "payroll", eventId: "cedar-payroll-reduction",
    effectiveAt: noFsa.date, contributionId: employeeDocument.contribution.contributionId,
    request: { ref: window("cedar-toolworks-payroll-request"), planRef: window(plan.planEvidence.ruleSnapshotId),
      lawRef: window(plan.law!.evidence.ruleSnapshotId), request: { ...originalRequest, evaluatedAt: date("2026-01-11"),
        historyThrough: date("2026-01-11"), payroll: [employeeDocument.contribution] } },
    contributions: [employeeDocument], final, journals: [{ ref: seed.funding.paycheck.journal, transaction: noFsa }],
    wageBases: wageBaseFacts.map(fact => ({ jurisdiction, regime: fact.regime, ruleId: fact.ruleId, ruleVersion: rule.version,
      legalPlanSourceId: fact.evidence.sourceId, legalPlanSourceVersion: fact.evidence.sourceVersion,
      publishedAt: fact.evidence.publishedAt, knownAt: fact.evidence.knownAt, effectiveFrom: fact.evidence.effectiveFrom,
      effectiveUntil: fact.evidence.effectiveUntil, before: money(premium ? "866.29" : "983.27"), exclusion: money(exact),
      after: money(mode === "zero" ? "983.27" : premium ? "832.48" : "949.46"),
    })),
  };
  const publisherId = `cedar-fsa-pay:${key}`;
  registerFsaRestrictedOriginalPublisher({ publisherId, readActive: q => {
    if (fsaScopeId(q.scope) !== eligibility || q.context.runId !== runContext.runId) return undefined;
    const original = [opening, reduction].find(row => row.eventId === q.eventId);
    return original && { original, completeThrough: runContext.dataCutoff };
  } });
  const ref = (doc: FsaRestrictedOriginal) => ({ version: "fsa-restricted-original/v1" as const, scope: planScope,
    publisherId, eventId: doc.eventId, digest: fsaRestrictedOriginalDigest(doc) });
  const fsa = ref(reduction);
  const wage: HouseholdWageOriginal = { ...original, ...stamp, fsa, employmentId, transaction: final,
    ...(premium === undefined ? {} : { health: premium.source }),
  };
  const wagePublisher = `cedar-paycheck:${key}`;
  registerHouseholdWageOriginalProvider({ publisherId: wagePublisher, readOriginals: q =>
    q.sourceId === wage.sourceId && q.context.eventId === noFsa.id && q.context.runId === runContext.runId
      ? { version: "household-wage-inventory/v1", publisherId: wagePublisher, sourceId: q.sourceId, context: q.context,
        checkedAt: runContext.asOf, completeThrough: runContext.dataCutoff, completeness: "complete", originals: [wage] } : undefined,
  });
  const initial = createAuthoritativeState(executable.reconciledOpeningState);
  applyFsaRestrictedStateEventAtomically(initial, ref(opening), { runId: runContext.runId, asOf: runContext.asOf,
    dataCutoff: runContext.dataCutoff, eventAt: period.start });
  const residence = [{ state_jurisdiction: "TEST:RESIDENCE", effective_date: "2026-01-01" }];
  const tax = createHouseholdTaxParticipant({ catalog: [rule], ownerId: family.household, simulationStart: period.start,
    filingStatuses: { [year]: { householdId: family.household, taxYear: year, status: "known", value: "married_joint", sources: [] } },
    benefitPeople: [family.worker, family.retiree].map(personId => ({ personId, residence, eligibility: [] })),
    incomes: [{ id: salaryId, ownerId: family.worker, employerId, incomeType: "salary", taxCharacter: "ordinary", grossOrNet: "gross",
      start: "2026-01-01", residence, work: [{ state_jurisdiction: "TEST:SERVICE", effective_date: "2026-01-01", allocation: "1" }], eligibility: [] }],
    eligibility: [], payrollWithholding: [withholding], payments: [], diagnostics: [],
    settlements: [{ id: "cedar-federal-final-2026", taxYear: year, jurisdiction, at: at("2027-04-15") }],
    refundAccountId: family.checking, fundingPolicy: createFundingPolicy({ id: fundingPolicyId("cedar-tax"),
      orderedSources: [{ kind: "cash_account", accountId: family.checking }], allowPartial: false, insufficientFundsBehavior: "unfunded" }),
  });
  const kernel = compileHouseholdKernel({ ...executable, reconciledOpeningState: initial, nonInvestmentPositionIds: [taxIds.creditPositionId],
    participants: [...(executable.participants ?? []).filter(p => p.id !== "tax"), tax],
    cashFlowInput: { ...executable.cashFlowInput!, incomes: [{ ...wage.stream, householdWageSource: {
      version: "household-wage-source/v1", bank: paycheckBank, fsa, ...(premium === undefined ? {} : { health: premium.source }), original: {
        version: "household-economic-original/v1", family: "wage", publisherId: wagePublisher,
        sourceId: wage.sourceId, revisionId: wage.revisionId, digest: householdWageOriginalDigest(wage),
      },
    } }] },
  }, period.start);
  return { ...f, planScope, kernel, initial, wage };
}

it.each([
  ["normal", "878.27", "33.81", "2001.77", "216.36", "108.01"],
  ["zero", "912.08", "0", "2035.58", "221.43", "113.08"],
  ["with_premium", "761.29", "33.81", "1884.79", "198.82", "90.47"],
] as const)("posts an original %s employee reduction and reconciles annual tax and credit exactly once", (mode, deposited, reduction, checking, tax, due) => {
  const f = signedPayroll(mode, mode);
  const input = { compiled: f.kernel.executable, runContext: f.runContext };
  const detail = runCompiledHouseholdProjection(input), independent = reference(input);
  const summary = runHouseholdForecastSummary({ kernel: f.kernel, runContext: f.runContext });
  expect(detail.reachedThrough, canonicalSerialize(detail.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(detail.state));
  expect(detail.state.accounts[family.checking]?.cash).toEqual(money(checking));
  expect(authoritativeFsaRestrictedPlan(detail.state, f.planScope)?.balance).toMatchObject({
    employeeFunded: money(reduction), employerFunded: money("0"), currentRemaining: money("343.55"),
  });
  const journals = detail.periods[0]!.transactions;
  for (const tx of journals) assertBalanced(tx);
  const [wage] = journals.filter(tx => tx.type === "payroll_income");
  expect(wage?.id).toBe(f.wage.transaction.id);
  expect(wage?.legs.find(leg => leg.type === "cash")?.amount).toEqual(money(deposited));
  expect(wage?.legs.find(leg => leg.type === "income")?.amount).toEqual(money("983.27"));
  const deductions = mode === "zero" ? [] : mode === "with_premium" ? [money("116.98"), money(reduction)] : [money(reduction)];
  expect(wage?.legs.filter(leg => leg.type === "expense").map(leg => leg.amount)).toEqual(deductions);
  expect(journals.find(tx => tx.type === "tax_liability")?.legs.find(leg => leg.type === "tax")?.amount).toEqual(money(tax));
  expect(journals.find(tx => tx.type === "tax_credit_application")?.legs.find(leg => leg.type === "asset")?.amount).toEqual(money("108.35"));
  expect(detail.state.liabilities[taxIds.liabilityId]?.balance).toEqual(money(due));
}, 30_000);

it("rejects a balanced but one-cent altered final payroll before any of the candidate period commits", () => {
  const f = signedPayroll("wrong-final", "one_cent");
  const detail = runCompiledHouseholdProjection({ compiled: f.kernel.executable, runContext: f.runContext });
  expect(detail.status).toBe("incomplete");
  expect(detail.periods).toHaveLength(0);
  expect(canonicalSerialize(detail.state)).toBe(canonicalSerialize(f.initial));
  expect(authoritativeFsaRestrictedPlan(detail.state, f.planScope)?.balance.employeeFunded).toEqual(money("0"));
});

it("retains factual paycheck cash and withholding when the independent FSA wage-law inventory is incomplete", () => {
  const f = signedPayroll("missing-wage-law", "missing_wage_law");
  const detail = runCompiledHouseholdProjection({ compiled: f.kernel.executable, runContext: f.runContext });
  expect(detail.reachedThrough, canonicalSerialize(detail.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(detail.state.accounts[family.checking]?.cash).toEqual(money("2001.77"));
  expect(detail.state.positions[taxIds.creditPositionId]?.carryingValue).toEqual(money("108.35"));
  expect(detail.state.positions[taxIds.creditPositionId]?.accountId).toBe(family.checking);
  expect(detail.outputCapabilities?.netWorth?.status).toBe("incomplete");
});
