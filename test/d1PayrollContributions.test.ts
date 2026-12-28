import { describe, expect, it } from "vitest";
import { domainId } from "../src/identity/index.js";
import { createAuthoritativeState } from "../src/state/index.js";
import { deriveStatements, createStatementFlowAccumulator, deriveStatementsFromFlows, deriveVerticalSliceStatements } from "../src/statements/index.js";
import { createAccountingLeg, createAccountingTransaction, accountingTransactionId, assertBalanced } from "../src/accounting/index.js";
import { payrollContributionCandidate, type PayrollContributionAllocation } from "../src/simulation/payrollContributions.js";
import type { ContributionCharacter, ContributionPolicy } from "../src/simulation/contributions.js";
import { decideContribution, recordContribution } from "../src/simulation/contributions.js";
import { contributionCharacters, type D1CapacityKind, type D1ContributionFacts } from "../src/rules/contribution2026.js";
import { authoredContributionRules, stableContributionRuleId } from "../src/application/compiler/contributionAuthoring.js";
import { authorPayrollContributionPlan, durablePayrollAllocations } from "../src/application/compiler/payrollAuthoring.js";
import { exportPersonalModelJson, importPersonalModelJson } from "../src/application/modelPortability.js";
import { createGoldenHouseholdDraft, addPersonalObject, patchPersonalObject, type JsonObject } from "../src/application/personalMvp.js";
import { compileCashFlow } from "../src/application/compiler/cashFlow.js";
import { compileInvestments } from "../src/application/compiler/investments.js";
import { runVerticalSlice2 } from "../src/simulation/verticalSlice2.js";
import { createRunContext, runId, scenarioId } from "../src/simulation/run.js";
import { createWorkplaceEventParticipant } from "../src/simulation/workplaceEvents.js";
import { runHouseholdKernel } from "../src/simulation/householdExecution.js";
import { compileHouseholdKernel } from "../src/simulation/r3/compiledHousehold.js";
import { createPrimitiveRuntimeStateStore } from "../src/simulation/period.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../src/simulation/r3/replayArtifact.js";
import { GOLDEN_HOUSEHOLD_IDS as golden } from "../src/application/goldenHousehold.js";
import { money, Quantity, SHARE, USD } from "../src/values/index.js";
import { instant } from "../src/time/index.js";
import { executeDomainOperation } from "../src/simulation/domainMechanics.js";
import { employerWage } from "./fixtures/employerWage.js";
import { wageStreamOriginal } from "../src/simulation/d2/integration/householdWages/index.js";

const id = (value: number) => `d1c50000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const person = domainId("person", golden.person), household = domainId("household", golden.household), cash = domainId("account", id(1));
const at = instant("2026-01-15T00:00:00.000Z");
const facts: D1ContributionFacts = { taxYear: 2026, ageAtYearEnd: 36, eligiblePlanCompensation: money("100000"), hsaFullYearEligible: true, hsaCoverage: "self" };
const policy = (character: ContributionCharacter, overrides: Partial<D1ContributionFacts> = {}, personId = String(person)): ContributionPolicy => {
  const kinds: D1CapacityKind[] = character.endsWith("_hsa") ? ["hsa_individual", ...(overrides.hsaCoverage === "family" ? ["hsa_family" as const] : [])] : ["401k_additions", ...(["traditional_401k", "roth_401k"].includes(character) ? ["401k_elective" as const] : [])];
  return { character, personId, householdId: household, facts: { ...facts, ...overrides }, excessPolicy: "reject", limits: kinds.map(kind => ({ kind, ruleId: stableContributionRuleId(kind === "hsa_family" ? household : personId, kind, 2026), target: kind === "hsa_family" ? { targetType: "household", targetId: household } : { targetType: "person", targetId: domainId("person", personId) }, bucketKey: kind === "401k_additions" ? "401k_additions:sponsor" : kind, includedCharacters: contributionCharacters(kind) })) };
};
const allocation = (number: number, character: ContributionCharacter, amount: string, overrides: Partial<D1ContributionFacts> = {}): PayrollContributionAllocation => ({ id: id(number), priority: number, accountId: domainId("account", id(number + 100)), positionId: domainId("position", id(number + 200)), policy: policy(character, overrides), calculation: { kind: "fixed", amount: money(amount) }, vestedFraction: "1" });
const opening = (allocations: readonly PayrollContributionAllocation[]) => createAuthoritativeState({ accounts: { [cash]: { id: cash, ownerId: person, kind: "checking", cash: money("0") }, ...Object.fromEntries(allocations.map(item => [item.accountId, { id: item.accountId, ownerId: domainId("person", item.policy.personId), kind: "retirement" as const, cash: money("0") }])) }, positions: Object.fromEntries(allocations.map(item => [item.positionId, { id: item.positionId, accountId: item.accountId, quantity: Quantity.parse("0", SHARE), price: money("100"), carryingValue: money("0") }])) });
const payroll = (state: ReturnType<typeof opening>, allocations: readonly PayrollContributionAllocation[],
  gross = "1000", installment = 1, signedEmployeeAmounts?: readonly string[]) => {
  return payrollWithOriginal(state, allocations, gross, installment, signedEmployeeAmounts).result;
};
const payrollWithOriginal = (state: ReturnType<typeof opening>, allocations: readonly PayrollContributionAllocation[],
  gross: string, installment: number, signedEmployeeAmounts?: readonly string[], allowLaterObservation = false) => {
  const earner = domainId("person", allocations[0]!.policy.personId);
  const bank = earner === person ? cash : domainId("account", id(998));
  const bankState = state.accounts[bank] === undefined
    ? createAuthoritativeState({ ...state, accounts: { ...state.accounts, [bank]: { id: bank, ownerId: earner, kind: "checking", cash: money("0") } } })
    : state;
  const incomeId = domainId("income", id(900 + installment));
  const runContext = createRunContext({ runId: runId(id(910)), scenarioId: scenarioId(golden.rootScenario),
    asOf: instant("2026-01-01T00:00:00.000Z"), dataCutoff: instant("2026-01-01T00:00:00.000Z"),
    simulationStart: instant("2026-01-01T00:00:00.000Z"), simulationEnd: instant("2026-02-01T00:00:00.000Z"), baseCurrency: USD });
  const period = { start: runContext.simulationStart, end: runContext.simulationEnd };
  const employeeDeductions = allocations.filter(item => !item.policy.character.startsWith("employer_")).map((item, index) => {
    if (item.calculation.kind !== "fixed") throw new Error("Expected fixed employee allocation");
    return { positionId: item.positionId, amount: signedEmployeeAmounts?.[index] ?? item.calculation.amount.amount.toString() };
  });
  const wage = employerWage(runContext, { householdId: household, personId: earner, bankAccountId: bank,
    bankOwner: "person", incomeId, employerId: "Synthetic D1 employer", gross, firstPayday: "2026-01-15",
    allocations, employeeDeductions, allowLaterObservation });
  const original = wage.originalAt(period);
  const result = payrollContributionCandidate(bankState, { id: original.transaction.id, incomeId, householdId: household,
    ownerId: earner, at, gross: money(gross), depositAccountId: bank, allocations, runContext,
    occurrenceId: original.occurrenceId, householdWage: { source: wage.income.householdWageSource!, stream: wageStreamOriginal(wage.income),
      period, context: { runId: runContext.runId, asOf: runContext.asOf, dataCutoff: runContext.dataCutoff,
        householdId: household, personId: earner, bankAccountId: bank, direction: "credit", eventAt: at, eventId: original.transaction.id } } });
  return { result, original: wage };
};

describe("D1 payroll recognition and shared contribution capacity", () => {
  it("converts a committed after-tax payroll contribution without taxing it again or consuming more capacity", () => {
    const afterTax = allocation(1, "after_tax_401k", "200");
    const paid = payroll(opening([afterTax]), [afterTax]);
    const rothPosition = domainId("position", id(900));
    const state = createAuthoritativeState({ ...paid.state, positions: { ...paid.state.positions, [rothPosition]: { id: rothPosition, accountId: afterTax.accountId, quantity: Quantity.parse("0", SHARE), price: money("100"), carryingValue: money("0") } } });
    const result = executeDomainOperation({ state, primitiveState: createPrimitiveRuntimeStateStore() }, { currency: "USD", holdings: [{ id: afterTax.positionId, accountId: afterTax.accountId, kind: "fund", lots: [], afterTaxBasis: "0" }, { id: rothPosition, accountId: afterTax.accountId, kind: "fund", lots: [], afterTaxBasis: "0" }], operations: [] }, { id: id(901), kind: "conversion", at: "2026-02-01T00:00:00.000Z", order: 10, amount: "200", holdingId: afterTax.positionId, destinationHoldingId: rothPosition, taxFacts: { residenceJurisdictions: [], workJurisdictions: [], eligibility: {} } });
    expect(paid.takeHomeCash.amount.toString()).toBe("800");
    expect(result.state.positions[afterTax.positionId]!.quantity.amount.toString()).toBe("0");
    expect(result.state.positions[rothPosition]!.quantity.amount.toString()).toBe("2");
    expect(result.facts.taxEconomics?.[0]?.income.traditionalDistributions.amount.toString()).toBe("0");
    expect(result.state.contributions).toEqual(paid.state.contributions);
    expect(deriveStatements(result.state, result.facts.transactions ?? [], USD).netWorth.amount.toString()).toBe("1000");
    result.facts.transactions?.forEach(assertBalanced);
  });
  it.each([[50, "8000"], [60, "11250"], [63, "11250"]] as const)("retains age %s catch-up after employer/after-tax additions nearly fill 415(c)", (age, catchup) => {
    const annual = { ageAtYearEnd: age, planHasRoth: true, priorYearSponsorWages: money("100000") };
    const employer = { ...allocation(1, "employer_401k", "70000", annual), priority: 20 }, afterTax = { ...allocation(2, "after_tax_401k", "1000", annual), priority: 10 };
    const elective = { ...allocation(3, "traditional_401k", "15000", annual), policy: { ...policy("traditional_401k", annual), excessPolicy: "auto_cap" as const } };
    const original = opening([employer, afterTax, elective]);
    const prior = payroll(original, [employer, afterTax], "1000");
    const rejected = decideContribution(prior.state, { ...elective.policy, excessPolicy: "reject" }, elective.accountId, at, money("15000"));
    expect(rejected.accepted.isZero()).toBe(true);
    expect(rejected.buckets.every(bucket => (bucket.consumedAmount ?? rejected.accepted).isZero())).toBe(true);
    const accepted = money("1000").plus(money(catchup));
    const result = payroll(prior.state, [elective], "20000", 2, [accepted.amount.toString()]);
    expect(result.takeHomeCash.equals(money("20000").minus(accepted))).toBe(true);
    const entry = Object.values(result.state.contributions!).find(item => item.character === "traditional_401k")!;
    expect(entry.amount.equals(accepted)).toBe(true);
    expect(entry.buckets.find(bucket => bucket.identity.includes(":401k_additions:"))!.amount.amount.toString()).toBe("1000");
    expect(entry.buckets.find(bucket => bucket.identity.includes(":401k_elective:"))!.amount.equals(accepted)).toBe(true);
    expect(Object.values(result.state.contributions!).flatMap(item => item.buckets.filter(bucket => bucket.identity.includes(":401k_additions:"))).reduce((sum, bucket) => sum.plus(bucket.amount), money("0")).amount.toString()).toBe("72000");
    expect(deriveStatements(result.state, result.transactions, USD).income.amount.toString()).toBe("20000");
    expect(deriveStatements(result.state, result.transactions, USD).netWorth.amount.toString()).toBe("91000");
    expect(Object.values(prior.state.contributions!)).toHaveLength(2);
    expect(original.contributions).toBeUndefined();
    result.transactions.forEach(assertBalanced);
  });
  it("requires Roth for catch-up triggered by exhausted additions, before ordinary 402(g) is exhausted", () => {
    const annual = { ageAtYearEnd: 50, planHasRoth: true, priorYearSponsorWages: money("150001") };
    const employer = allocation(1, "employer_401k", "71000", annual), traditional = allocation(2, "traditional_401k", "9000", annual), roth = allocation(3, "roth_401k", "8000", annual);
    const prior = payroll(opening([employer, traditional, roth]), [employer], "1000");
    expect(() => decideContribution(prior.state, traditional.policy, traditional.accountId, at, money("9000"))).toThrow("Applicable catch-up deferrals must be Roth");
    const capped = decideContribution(prior.state, { ...traditional.policy, excessPolicy: "auto_cap" }, traditional.accountId, at, money("9000"));
    expect(capped.accepted.amount.toString()).toBe("1000");
    const committed = recordContribution(prior.state, traditional.policy, traditional.accountId, "later:traditional", at, capped);
    const catchup = decideContribution(committed, roth.policy, roth.accountId, at, money("8000"));
    expect(catchup.accepted.amount.toString()).toBe("8000");
    expect(catchup.buckets.find(bucket => bucket.bucketIdentity.includes(":401k_additions:"))!.consumedAmount!.isZero()).toBe(true);
    expect(Object.values(prior.state.contributions!)).toHaveLength(1);
  });
  it("balances gross salary, four employee characters, match, fixed employer benefit and HSA seed", () => {
    const allocations = [allocation(1, "traditional_401k", "100"), allocation(2, "roth_401k", "50"), allocation(3, "after_tax_401k", "25"), allocation(4, "employee_hsa", "50"),
      { ...allocation(5, "employer_401k", "0"), calculation: { kind: "match" as const, rate: "0.5", compensationCapRate: "0.06" } }, allocation(6, "employer_401k", "40"), allocation(7, "employer_hsa", "25")];
    const original = opening(allocations), result = payroll(original, allocations);
    expect(result.gross.amount.toString()).toBe("1000"); expect(result.takeHomeCash.amount.toString()).toBe("775");
    expect(result.state.positions[allocations[4]!.positionId]!.carryingValue.amount.toString()).toBe("30");
    const statements = deriveStatements(result.state, result.transactions, USD);
    expect(statements.income.amount.toString()).toBe("1095"); expect(statements.netWorth.amount.toString()).toBe("1095");
    expect(statements.operatingCashFlow.amount.toString()).toBe("775"); expect(statements.expenses.isZero()).toBe(true);
    expect(Object.values(result.state.contributions!)).toHaveLength(7);
    const additions = Object.values(result.state.contributions!).flatMap(entry => entry.buckets.filter(bucket => bucket.identity.includes("401k_additions"))).reduce((sum, bucket) => sum.plus(bucket.amount), money("0"));
    expect(additions.amount.toString()).toBe("245");
    result.transactions.forEach(assertBalanced); expect(original.accounts[cash]!.cash.isZero()).toBe(true);
  });
  it.each([[36, "24500"], [50, "32500"], [60, "35750"], [63, "35750"], [64, "32500"]])("enforces age %s elective capacity across two participant paths", (age, limit) => {
    const first = allocation(1, "roth_401k", "20000", { ageAtYearEnd: age, planHasRoth: true, priorYearSponsorWages: money("100000") });
    const second = { ...allocation(2, "traditional_401k", "20000", { ageAtYearEnd: age, planHasRoth: true, priorYearSponsorWages: money("100000") }), policy: { ...policy("traditional_401k", { ageAtYearEnd: age, planHasRoth: true, priorYearSponsorWages: money("100000") }), excessPolicy: "auto_cap" as const } };
    const result = payroll(opening([first, second]), [first, second], "50000", 1, ["20000", money(limit).minus(money("20000")).amount.toString()]);
    expect(Object.values(result.state.contributions!).reduce((sum, entry) => sum.plus(entry.amount), money("0")).amount.toString()).toBe(limit);
    expect(result.takeHomeCash.equals(money("50000").minus(money(limit)))).toBe(true);
  });
  it("excludes catch-up from annual additions and requires Roth catch-up for high prior sponsor wages", () => {
    const employer = allocation(2, "employer_401k", "47500", { ageAtYearEnd: 60, planHasRoth: true, priorYearSponsorWages: money("160000") });
    const employee = allocation(1, "roth_401k", "35750", { ageAtYearEnd: 60, planHasRoth: true, priorYearSponsorWages: money("160000") });
    const result = payroll(opening([employee, employer]), [employee, employer], "100000");
    const additions = Object.values(result.state.contributions!).flatMap(entry => entry.buckets.filter(bucket => bucket.identity.includes("401k_additions"))).reduce((sum, bucket) => sum.plus(bucket.amount), money("0"));
    expect(additions.amount.toString()).toBe("72000");
    const traditional = { ...employee, policy: { ...employee.policy, character: "traditional_401k" as const } };
    expect(() => payroll(opening([traditional]), [traditional], "100000")).toThrow(/must be Roth/);
  });
  it("caps employer annual additions after employee usage and rolls back a rejected payroll", () => {
    const employee = allocation(1, "after_tax_401k", "250", { eligiblePlanCompensation: money("300") });
    const employer = allocation(2, "employer_401k", "100", { eligiblePlanCompensation: money("300") });
    const original = opening([employee, employer]); expect(() => payroll(original, [employee, employer])).toThrow();
    expect(original.contributions).toBeUndefined(); expect(original.accounts[cash]!.cash.isZero()).toBe(true);
    const capped = { ...employer, policy: { ...employer.policy, excessPolicy: "auto_cap" as const } };
    const result = payroll(original, [employee, capped]);
    expect(result.state.positions[employer.positionId]!.carryingValue.amount.toString()).toBe("50");
    expect(result.takeHomeCash.amount.toString()).toBe("750");
  });
  it("posts a non-elective employer percentage without reducing take-home cash", () => {
    const employer = { ...allocation(1, "employer_401k", "0"), calculation: { kind: "percent" as const, rate: "0.03" } };
    const result = payroll(opening([employer]), [employer], "2000");
    expect(result.takeHomeCash.amount.toString()).toBe("2000");
    expect(result.state.positions[employer.positionId]!.carryingValue.amount.toString()).toBe("60");
    expect(deriveStatements(result.state, result.transactions, USD).income.amount.toString()).toBe("2060");
  });
  it.each([[36, "400"], [55, "1400"]])("shares age %s self-only HSA capacity between employee and employer", (age, employerAccepted) => {
    const employee = allocation(1, "employee_hsa", "4000", { ageAtYearEnd: age });
    const employer = { ...allocation(2, "employer_hsa", "1500", { ageAtYearEnd: age }), policy: { ...policy("employer_hsa", { ageAtYearEnd: age }), excessPolicy: "auto_cap" as const } };
    const result = payroll(opening([employee, employer]), [employee, employer], "5000");
    expect(result.state.positions[employer.positionId]!.carryingValue.amount.toString()).toBe(employerAccepted);
    expect(result.takeHomeCash.amount.toString()).toBe("1000");
    expect(Object.values(result.state.contributions!).reduce((sum, entry) => sum.plus(entry.amount), money("0")).equals(money("4000").plus(money(employerAccepted)))).toBe(true);
  });
  it("shares ordinary HSA family capacity while each spouse keeps an individual catch-up", () => {
    const first = allocation(1, "employee_hsa", "5500", { ageAtYearEnd: 55, hsaCoverage: "family", hsaFamilyAllocation: money("4500") });
    const spouse = { ...allocation(2, "employee_hsa", "5250", { ageAtYearEnd: 55, hsaCoverage: "family", hsaFamilyAllocation: money("4250") }), policy: policy("employee_hsa", { ageAtYearEnd: 55, hsaCoverage: "family", hsaFamilyAllocation: money("4250") }, id(999)) };
    const original = opening([first, spouse]);
    const one = payroll(original, [first], "10000"), two = payroll(one.state, [spouse], "10000", 2);
    const family = Object.values(two.state.contributions!).flatMap(entry => entry.buckets.filter(bucket => bucket.identity.includes(":hsa_family:"))).reduce((sum, bucket) => sum.plus(bucket.amount), money("0"));
    expect(family.amount.toString()).toBe("8750");
    expect(Object.values(two.state.contributions!).reduce((sum, entry) => sum.plus(entry.amount), money("0")).amount.toString()).toBe("10750");
    const extra = { ...allocation(3, "employer_hsa", "1", { ageAtYearEnd: 55, hsaCoverage: "family", hsaFamilyAllocation: money("4500") }), accountId: first.accountId, positionId: first.positionId };
    expect(() => payroll(two.state, [extra], "1000", 3)).toThrow();
  });
  it("round-trips durable salary allocation, rule and plan-scope identities", () => {
    const authored = authorPayrollContributionPlan(createGoldenHouseholdDraft(), { primitiveId: id(888), investmentId: golden.retirementInvestment, incomeId: golden.income, priority: 10, character: "traditional_401k", calculation: { kind: "percent", rate: "0.05" }, planKey: "sponsor", vestedFraction: "1", excessPolicy: "reject", facts: { taxYear: 2026, ageAtYearEnd: 36, eligiblePlanCompensation: "100000" } });
    const imported = importPersonalModelJson(exportPersonalModelJson(authored));
    expect(durablePayrollAllocations(imported)).toEqual(durablePayrollAllocations(authored));
    expect(authoredContributionRules(golden.person, ["401k_additions"], 2026, { planKey: "sponsor" })[0]!.contribution_limits).toMatchObject([{ bucket_key: "401k_additions:sponsor" }]);
  });
  it("rejects a taxable workplace wrapper before authoring an allocation", () => {
    const original = createGoldenHouseholdDraft();
    const object = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
    const model: typeof original = { ...original, objects: { ...original.objects, Account: original.objects.Account!.map(value => object(value) && value.account_id === golden.retirementAccount ? { ...value, tax_treatment: "taxable" } : value) } };
    expect(() => authorPayrollContributionPlan(model, { primitiveId: id(888), investmentId: golden.retirementInvestment, incomeId: golden.income, priority: 10, character: "traditional_401k", calculation: { kind: "fixed", amount: "100" }, planKey: "sponsor", vestedFraction: "1", excessPolicy: "reject", facts: { taxYear: 2026, ageAtYearEnd: 36, eligiblePlanCompensation: "100000" } })).toThrow("PAYROLL_DESTINATION_TAX_TREATMENT_MISMATCH");
    expect(model.objects.Investment).toEqual(original.objects.Investment);
  });
  it("rejects duplicate event identities and same-instant vest/forfeit before changing the baseline", () => {
    const model = createGoldenHouseholdDraft();
    const plan = { primitiveId: id(888), investmentId: golden.retirementInvestment, incomeId: golden.income, priority: 10, character: "employer_401k" as const, calculation: { kind: "fixed" as const, amount: "400" }, planKey: "sponsor", vestedFraction: "0.25", excessPolicy: "reject" as const, facts: { taxYear: 2026, eligiblePlanCompensation: "100000" } };
    expect(() => authorPayrollContributionPlan(model, { ...plan, contingentEvents: [{ eventId: id(987), date: "2026-02-10", kind: "vest" }, { eventId: id(987), date: "2026-02-11", kind: "forfeit" }] })).toThrow("WORKPLACE_EVENT_AMBIGUOUS");
    expect(() => authorPayrollContributionPlan(model, { ...plan, contingentEvents: [{ eventId: id(987), date: "2026-02-10", kind: "vest" }, { eventId: id(988), date: "2026-02-10", kind: "forfeit" }] })).toThrow("WORKPLACE_EVENT_AMBIGUOUS");
    expect(durablePayrollAllocations(model)).toEqual([]);
  });
  it("authors and executes both spouses' family HSA allocations through the canonical compilers", () => {
    let model = createGoldenHouseholdDraft();
    model = patchPersonalObject(model, "Household", golden.household, { members: [golden.person, id(999)], filing_status: "married_joint", household_type: "couple" });
    model = patchPersonalObject(model, "Person", golden.person, { date_of_birth: "1971-01-01" });
    model = addPersonalObject(model, "Person", id(999), { household_id: golden.household, first_name: "Spouse", last_name: "Example", date_of_birth: "1971-01-01", residence_jurisdiction: "US-NY" });
    model = addPersonalObject(model, "Income", id(998), { owner_id: id(999), income_type: "salary", source: "Spouse salary", amount: "9000", frequency: "monthly", start_date: "2026-01-02", gross_or_net: "gross" });
    const object = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
    model = { ...model, objects: { ...model.objects,
      Person: model.objects.Person!.map(value => object(value) && value.person_id === golden.person ? { ...value, date_of_birth: "1971-01-01" } : value),
      Account: model.objects.Account!.map(value => object(value) && (value.account_id === golden.retirementAccount || value.account_id === golden.brokerageAccount) ? { ...value, account_type: "hsa_investment", tax_treatment: "tax_free", owner_id: value.account_id === golden.brokerageAccount ? id(999) : golden.person } : value),
      Investment: model.objects.Investment!.map(value => object(value) && value.investment_id === golden.brokerageInvestment ? { ...value, owner_id: id(999), tax_treatment: "tax_free" } : value),
    } };
    const annual = { taxYear: 2026, ageAtYearEnd: 55, hsaFullYearEligible: true, hsaCoverage: "family" as const };
    model = authorPayrollContributionPlan(model, { primitiveId: id(888), investmentId: golden.retirementInvestment, incomeId: golden.income, priority: 10, character: "employee_hsa", calculation: { kind: "fixed", amount: "5500" }, vestedFraction: "1", excessPolicy: "reject", facts: { ...annual, hsaFamilyAllocation: "4500" } });
    model = authorPayrollContributionPlan(model, { primitiveId: id(889), investmentId: golden.brokerageInvestment, incomeId: id(998), priority: 20, character: "employee_hsa", calculation: { kind: "fixed", amount: "5250" }, vestedFraction: "1", excessPolicy: "reject", facts: { ...annual, hsaFamilyAllocation: "4250" } });
    model = importPersonalModelJson(exportPersonalModelJson(model));
    const cashFlow = compileCashFlow(model, { baseCurrency: "USD", simulationStart: "2026-01-01", simulationEnd: "2026-02-01", months: 1, sameInstantCashFlowOrder: "income_before_expense", executionAccountId: golden.checking });
    expect(cashFlow.status, JSON.stringify(cashFlow)).toBe("compiled"); if (cashFlow.status !== "compiled") throw new Error("Spouse HSA compilation failed");
    const investments = compileInvestments(model, { baseCurrency: "USD", asOf: "2026-01-01", simulationStart: "2026-01-01", simulationEnd: "2026-02-01", months: 1, executionOwnerId: golden.person, purchaseInstructions: [], transferInstructions: [] });
    expect(investments.status, JSON.stringify(investments)).toBe("compiled");
    if (investments.status !== "compiled") throw new Error("Spouse positions failed compilation");
    expect(investments.value.openingState.accounts[golden.brokerageAccount]!.ownerId).toBe(id(999));
    const result = runVerticalSlice2({ input: cashFlow.value.input, openingState: cashFlow.value.openingState, months: 1, runContext: createRunContext({ runId: runId(id(990)), scenarioId: scenarioId(golden.rootScenario), asOf: instant("2026-01-01T00:00:00.000Z"), dataCutoff: instant("2026-01-01T00:00:00.000Z"), simulationStart: instant("2026-01-01T00:00:00.000Z"), simulationEnd: instant("2026-02-01T00:00:00.000Z"), baseCurrency: USD }) });
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
    expect(result.state.accounts[golden.checking]!.cash.amount.toString()).toBe("22450");
    expect(Object.values(result.state.contributions!).reduce((sum, entry) => sum.plus(entry.amount), money("0")).amount.toString()).toBe("10750");
    const statements = deriveStatements(result.state, result.periods[0]!.transactions, USD);
    expect(statements.income.amount.toString()).toBe("18000");
    expect(statements.expenses.amount.toString()).toBe("4800");
  });
  it.each(["vest", "forfeit"] as const)("round-trips an explicit full %s event and replays its committed effects", kind => {
    const employer = { ...allocation(1, "employer_401k", "400"), vestedFraction: "0.25" };
    const { result: contributed, original } = payrollWithOriginal(opening([employer]), [employer], "1000", 1, undefined, true);
    const state = contributed.state;
    state.positions[employer.positionId] = { ...state.positions[employer.positionId]!, price: money("110") };
    const event = { eventId: id(987), positionId: employer.positionId, at: instant("2026-02-10T00:00:00.000Z"), kind };
    const context = createRunContext({ runId: runId(id(986)), scenarioId: scenarioId(golden.rootScenario), asOf: instant("2026-02-01T00:00:00.000Z"), dataCutoff: instant("2026-02-01T00:00:00.000Z"), simulationStart: instant("2026-02-01T00:00:00.000Z"), simulationEnd: instant("2026-03-01T00:00:00.000Z"), baseCurrency: USD });
    const kernel = compileHouseholdKernel({ reconciledOpeningState: state, reconciledPrimitiveState: createPrimitiveRuntimeStateStore(), executionMonths: 1, scenarioIdentity: context.scenarioId, scenarioBindings: {}, standaloneAssets: [], participants: [createWorkplaceEventParticipant([event])] }, context.simulationStart);
    const result = runHouseholdKernel({ kernel, runContext: context });
    expect(result.status).toBe("completed");
    expect(result.periods[0]!.statements.income.isZero()).toBe(true); expect(result.periods[0]!.statements.expenses.isZero()).toBe(true);
    expect(result.periods[0]!.netWorth.amount.toString()).toBe(kind === "vest" ? "1440" : "1110");
    expect(Object.values(result.state.contributions!)).toHaveLength(1);
    const artifact = createPortableHouseholdReplayArtifact(result);
    const beforeRestore = { ...original.reads };
    const restored = restorePortableHouseholdReplayArtifact(artifact);
    expect(original.reads.employer).toBeGreaterThan(beforeRestore.employer);
    expect(original.reads.bank).toBeGreaterThan(beforeRestore.bank);
    expect(runHouseholdKernel({ kernel: restored.replay.kernel, runContext: restored.replay.runContext }).state).toEqual(result.state);
    expect(restorePortableHouseholdReplayArtifact(artifact)).toBe(restored);
    original.source.mode = "withdrawn";
    try {
      expect(() => restorePortableHouseholdReplayArtifact(artifact)).toThrow("HOUSEHOLD_REPLAY_BASIS_MISMATCH");
      expect(() => restorePortableHouseholdReplayArtifact(structuredClone(artifact))).toThrow("HOUSEHOLD_REPLAY_BASIS_MISMATCH");
    } finally {
      original.source.mode = "available";
    }
    const authored = authorPayrollContributionPlan(createGoldenHouseholdDraft(), { primitiveId: id(888), investmentId: golden.retirementInvestment, incomeId: golden.income, priority: 10, character: "employer_401k", calculation: { kind: "fixed", amount: "400" }, planKey: "sponsor", vestedFraction: "0.25", excessPolicy: "reject", facts: { taxYear: 2026, eligiblePlanCompensation: "100000" }, contingentEvents: [{ eventId: id(987), date: "2026-02-10", kind }] });
    expect(durablePayrollAllocations(importPersonalModelJson(exportPersonalModelJson(authored)))[0]!.events).toMatchObject([{ eventId: id(987), kind, at: "2026-02-10T00:00:00.000Z" }]);
  });
});

describe("signed statement postings", () => {
  it.each(["income", "gain", "expense", "tax"] as const)("nets both posting directions for %s", type => {
    const normal = type === "income" || type === "gain" ? "credit" as const : "debit" as const;
    const reverse = normal === "credit" ? "debit" as const : "credit" as const;
    const transaction = (key: string, posting: "credit" | "debit", amount: string) => createAccountingTransaction({ id: accountingTransactionId(key), date: at, type: "recognition", legs: [createAccountingLeg({ type, posting, amount: money(amount) }), createAccountingLeg({ type: "equity", posting: posting === "credit" ? "debit" : "credit", amount: money(amount) })] });
    const statements = deriveStatements(createAuthoritativeState({}), [transaction("first", normal, "100"), transaction("reverse", reverse, "40")], USD);
    expect((type === "income" ? statements.income : type === "gain" ? statements.gains : statements.expenses).amount.toString()).toBe("60");
    expect(statements.operatingCashFlow.isZero()).toBe(true);
  });
  it("reconciles a tax accrual and partial credit reversal in direct and streamed derivation", () => {
    const liability = domainId("liability", id(777));
    const state = createAuthoritativeState({ liabilities: { [liability]: { id: liability, balance: money("60") } } });
    const accrual = createAccountingTransaction({ id: accountingTransactionId("tax:first"), date: at, type: "tax_liability", legs: [createAccountingLeg({ type: "tax", posting: "debit", amount: money("100") }), createAccountingLeg({ type: "liability", posting: "credit", entityId: liability, amount: money("100") })] });
    const reversal = createAccountingTransaction({ id: accountingTransactionId("tax:reversal"), date: at, type: "tax_liability_reversal", legs: [createAccountingLeg({ type: "tax", posting: "credit", amount: money("40") }), createAccountingLeg({ type: "liability", posting: "debit", entityId: liability, amount: money("40") })] });
    const accumulator = createStatementFlowAccumulator(USD); accumulator.add(accrual); accumulator.add(reversal);
    const direct = deriveStatements(state, [accrual, reversal], USD), streamed = deriveStatementsFromFlows(state, accumulator.snapshot(), USD), vertical = deriveVerticalSliceStatements(state, [accrual, reversal], USD);
    expect(direct).toEqual(streamed); expect(direct.expenses.amount.toString()).toBe("60"); expect(direct.liabilities.amount.toString()).toBe("60");
    expect(vertical.netIncome.amount.toString()).toBe("-60"); expect(direct.operatingCashFlow.isZero()).toBe(true);
  });
});

describe("contribution rejection evidence before posting", () => {
  const item = allocation(7, "roth_401k", "10");
  const state = opening([item]);
  const origin = { allocationId: item.id, positionId: item.positionId, incomeId: golden.income, method: "fixed" };
  const reject = (changed: ContributionPolicy, date = at) => {
    try { decideContribution(state, changed, item.accountId, date, money("10"), origin); }
    catch (error) {
      expect(error).toMatchObject({ name: "ValidationError", issues: [expect.objectContaining({
        code: "RULE_INPUT_INVALID", entityId: item.id, character: "roth_401k", operation: "payroll contribution",
        taxYear: date.slice(0,4), at: date, relatedIds: expect.arrayContaining([item.positionId, golden.income, item.accountId]),
      })] });
      expect(Object.keys(state.contributions ?? {})).toEqual([]);
      return (error as import("../src/diagnostics/index.js").ValidationError).issues[0];
    }
    throw new Error("Missing rejection");
  };
  it("does not admit modeled workplace policies on a provider-backed paycheck", () => {
    const marked = { ...item, policy: { ...item.policy, modeledWorkplace: true as const } };
    expect(() => payroll(state,[marked])).toThrow(/Modeled workplace assumptions require a forecast salary/);
    expect(Object.keys(state.contributions ?? {})).toHaveLength(0);
  });
  it("uses only ordinary modeled room without prior wages, including the last cent", () => {
    const plan = { ...policy("roth_401k", { ageAtYearEnd: 60, planHasRoth: true }), modeledWorkplace: true as const };
    const first = decideContribution(state, plan, item.accountId, at, money("24499.99"), origin);
    const next = recordContribution(state, plan, item.accountId, id(705), at, first);
    const cent = decideContribution(next, plan, item.accountId, at, money("0.01"), origin);
    expect(cent.accepted).toEqual(money("0.01"));
    expect(cent.buckets.find(b => b.bucketIdentity.includes("401k_elective"))?.facts.catchupPending).toBe(true);
    expect(() => decideContribution(next, plan, item.accountId, at, money("0.02"), origin)).toThrow(/ROTH_CATCHUP_PRIOR_WAGES_REQUIRED/);
    expect(Object.keys(next.contributions!)).toHaveLength(1);
    const verified = { ...plan, facts: { ...plan.facts, priorYearSponsorWages: money("150000.01") } };
    expect(decideContribution(next, verified, item.accountId, at, money("11250.01"), origin).accepted).toEqual(money("11250.01"));
    expect(decideContribution(next, verified, item.accountId, at, money("11250.02"), origin).accepted.isZero()).toBe(true);
    expect(reject({ ...plan, facts: { ...plan.facts, planHasRoth: false } })).toMatchObject({ requirement: "ROTH_FEATURE_UNAVAILABLE" });
  });
  it("distinguishes the actual missing eligible pay rule from catch-up wages", () => {
    const { eligiblePlanCompensation: _pay, ...without } = facts;
    expect(reject({ ...item.policy, facts: without })).toMatchObject({ requirement: "PLAN_COMPENSATION_REQUIRED",
      ruleId: item.policy.limits[0]!.ruleId, ruleKind: "401k_additions", sponsorId: "sponsor" });
    expect(reject(policy("roth_401k", { ageAtYearEnd: 56, planHasRoth: true }))).toMatchObject({
      requirement: "ROTH_CATCHUP_PLAN_AND_PRIOR_WAGES_REQUIRED", ruleKind: "401k_elective" });
  });
  it("preserves owner mismatch and missing bucket without inventing a limit", () => {
    expect(reject({ ...item.policy, personId: id(99) })).toMatchObject({ fieldPath: "owner_id", personId: id(99) });
    expect(reject({ ...item.policy, limits: [] })).toMatchObject({ fieldPath: "limits" });
  });
  it("records only binding limits before all-or-nothing rejection", () => {
    const under = policy("roth_401k", { eligiblePlanCompensation: money("1000") });
    const decide = (amount: string, plan = under) => decideContribution(state,plan,item.accountId,at,money(amount),origin);
    expect(decide("1000").limitingKinds).toBeUndefined();
    expect(decide("1000.01").limitingKinds).toEqual(["401k_additions"]);
    expect(decide("24500.01",item.policy).limitingKinds).toEqual(["401k_elective"]);
    expect(decide("24500.01").limitingKinds?.slice().sort()).toEqual(["401k_additions","401k_elective"]);
    expect(decide("1000.01").accepted.isZero()).toBe(true);
    expect(Object.keys(state.contributions ?? {})).toEqual([]);
  });
  it("separates incompatible facts from missing law", () => {
    const next = instant("2027-01-15T00:00:00.000Z");
    expect(reject(item.policy, next)).toMatchObject({ fieldPath: "taxYear", factsYear: "2026", taxYear: "2027" });
    expect(reject(policy("roth_401k", { taxYear: 2027 }), next)).toMatchObject({ requirement: "CONTRIBUTION_LAW_YEAR_UNAVAILABLE" });
  });
});
