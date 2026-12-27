import { describe, expect, it } from "vitest";
import { createGoldenHouseholdDraft, addPersonalObject, runPersonalForecast } from "../src/application/personalMvp.js";
import { exportPersonalModelJson, importPersonalModelJson } from "../src/application/modelPortability.js";
import { completeTreasuryOpening, correctCoverage, requestContext, changeRequest, reopenCoverage, planningRequests, requestProblems, requestQuestions, requestStatus, recordCoverage, standaloneLoanProfiles, type Request } from "../src/application/planningRequests.js";
import { objects } from "../src/application/compiler/shared.js";
import { modeledPayrollKey } from "../src/simulation/d2/integration/householdWages/modeledPayroll.js";

const model = createGoldenHouseholdDraft();
const person = String(objects(model, "Person")[0]!.person_id);
const bank = String(objects(model, "Account")[0]!.account_id);
const id = "ed940001-0000-4000-8000-000000000001";
const date = "2026-02-01";
const election: Request = { id, goal: "medicare", answers: { person, date, kind: "enrolled", part: "B", amount: "0" } };

describe("Source requests never supply posting authority", () => {
  it.each(["auto", "student"])("uses a saved %s schedule only in the isolated loan forecast", liability_type => {
    const loan = "ed940001-0000-4000-8000-000000000002";
    const draft = addPersonalObject({ ...model, objects: { ...model.objects, Liability: [] } }, "Liability", loan, {
      name: "Fixed loan", owner_id: person, liability_type, rate_type: "fixed", payment_frequency: "monthly",
      principal: "1000", current_balance: "1000", interest_rate: "0", origination_date: "2026-01-01", maturity_date: "2026-02-15" });
    const plan: Request = { id, goal: "loan", answers: { loan, date: "2026-01-15", bank, priority: "1", amount: "0.01", extraDate: "2026-01-15" } };
    expect(() => changeRequest(draft, { ...plan, answers: { ...plan.answers, extraDate: "2026-01-16" } })).toThrow(/scheduled/);
    const saved = importPersonalModelJson(exportPersonalModelJson(changeRequest(draft, plan)));
    expect(planningRequests(saved)).toEqual([]);
    expect(() => changeRequest(saved, { ...plan, id: "ed940001-0000-4000-8000-000000000003" })).toThrow(/existing/);
    const liabilityExecutionProfiles = standaloneLoanProfiles(saved);
    expect(liabilityExecutionProfiles).toMatchObject([{ totalPayments: 2, fundingAccountId: bank, settlementPriority: 1 }]);
    const result = runPersonalForecast(saved, { scope: "liabilities", asOf: "2026-01-01", simulationStart: "2026-01-01",
      simulationEnd: "2026-03-01", dataCutoff: "2026-01-01", baseCurrency: "USD", months: 2, executionOwnerId: person,
      sameInstantCashFlowOrder: "income_before_expense", liabilityExecutionProfiles });
    expect(result).toMatchObject({ status: "completed", actualHistoryAvailable: false, liabilityOccurrences: [
      { scheduledPrincipalPaid: { exact: "500" }, extraPrincipalPaid: { exact: "0.01" }, endingPrincipal: { exact: "499.99" } },
      { scheduledPrincipalPaid: { exact: "499.99" }, endingPrincipal: { exact: "0" } },
    ] });
    expect(standaloneLoanProfiles(changeRequest(saved, plan, true))).toEqual([]);
    expect(saved.objects.Transaction).toBeUndefined();
  });
  it("preserves zero, unknown and no election without publishing or retaining incompatible answers", () => {
    const saved = changeRequest(model, election);
    expect(modeledPayrollKey(saved)).not.toBe(modeledPayrollKey(model));
    expect(planningRequests(importPersonalModelJson(exportPersonalModelJson(saved)))).toEqual([election]);
    expect(saved.objects.Income).toBe(model.objects.Income);
    expect(saved.objects.Transaction).toBeUndefined();
    const none = changeRequest(saved, { ...election, answers: { ...election.answers, kind: "none", bank } });
    expect(planningRequests(none)[0]?.answers).toEqual({ person, date, kind: "none" });
    expect(planningRequests(changeRequest(none, election, true))).toEqual([]);
    expect(() => changeRequest(saved, { ...election, id: id.slice(0,-1) + "2" })).toThrow(/already/);
  });
  it("checks exact cents, deleted links, wrong owners and unsupported requests", () => {
    const quote: Request = { id, goal: "social", answers: { person, date, quoted: date, amount: "0.01", kind: "own", withholding: "0.01" } };
    expect(requestProblems(model, quote)).toEqual({});
    expect(() => changeRequest(model, { ...quote, answers: { ...quote.answers, amount: "0.009" } })).toThrow(/decimal/);
    expect(() => changeRequest(model, { ...quote, answers: { ...quote.answers, withholding: "0.02" } })).toThrow(/deductions/);
    expect(() => changeRequest(model, { ...election, answers: { ...election.answers, person: bank } })).toThrow(/selection/);
    expect(requestStatus("education", { kind: "transfer" })).toBe("unsupported");
    expect(requestQuestions(model, "withdrawal", {}).find(q => q.key === "bank")?.options).toEqual([]);
  });
  it("admits a monthly member premium only as a canonical policy with no invented salary, bank signature or duplicate expense", () => {
    const coverage: Request = { id, goal: "coverage", answers: { person, date, end: "2027-01-01", route: "bank", bank, amount: "100.01" } };
    const result = recordCoverage(model, coverage);
    expect(objects(result, "Insurance")).toContainEqual(expect.objectContaining({ insurance_type: "health", premium: "100.01", premium_account_id: bank }));
    expect(result.objects.Expense).toBe(model.objects.Expense);
    expect(planningRequests(result)).toHaveLength(0);
    expect(() => recordCoverage(result, coverage)).toThrow(/existing/);
    expect(() => correctCoverage(result, { ...coverage, answers: { ...coverage.answers, end: date } })).toThrow(/end after/);
    expect(objects(result, "Insurance")[0]?.premium).toBe("100.01");
    const payroll = correctCoverage(result, { ...coverage, answers: { ...coverage.answers, amount: "0.01",
      route: "payroll", salary: String(objects(model, "Income")[0]!.income_id), employer: "19.99" } });
    expect(objects(payroll, "Insurance")).toEqual([expect.objectContaining({ insurance_id: id, premium: "0.01" })]);
    expect(objects(payroll, "Insurance")[0]).not.toHaveProperty("premium_account_id");
    expect(objects(payroll, "CoverageLink")).toEqual([{ version: 1, policy: id, salary: objects(model, "Income")[0]!.income_id, employer: "19.99" }]);
    const removed = correctCoverage(payroll, coverage, true);
    expect(removed.objects).toMatchObject({ Insurance: [], CoverageLink: [], PlanningRequest: [] });
    expect(removed.objects.Income).toBe(model.objects.Income);
    const reopened = reopenCoverage(importPersonalModelJson(exportPersonalModelJson(result)), id);
    expect(planningRequests(reopened)).toEqual([coverage]);
    expect(objects(reopened, "Insurance")).toEqual([]);
    expect(() => reopenCoverage({ ...result, objects: { ...result.objects, CoverageLink: [] } }, id)).toThrow(/original owner/);
  });
  it.each(["tips", "series_ee"])("records one %s custody lot without manufacturing returns or authority", instrument_subtype => {
    const account = objects(model, "Account").find(row => row.account_type === "taxable_brokerage")!;
    const draft = addPersonalObject(model, "Investment", id, { investment_type: "bond", instrument_subtype,
      account_id: account.account_id!, quantity: "1", cost_basis: "500", acquisition_date: "2025-01-01" });
    expect(() => completeTreasuryOpening(draft, id, "", "511")).toThrow(/reference/);
    expect(() => completeTreasuryOpening(draft, id, "lot-A", "511.001")).toThrow(/cents/);
    const saved = completeTreasuryOpening(draft, id, "lot-A", "511.01");
    expect(objects(saved, "Investment").at(-1)).toMatchObject({ price: "511.01", market_value: "511.01", account_id: account.account_id,
      tax_lots: [{ id: "lot-A", quantity: "1", basis: "500", acquired: "2025-01-01" }] });
    expect(() => completeTreasuryOpening(saved, id, "lot-B", "511")).toThrow(/existing/);
  });
  it("calculates age and only the explicitly known quote deductions", () => {
    const answers = { person, date, kind: "own", amount: "1000.01", withholding: "43.18", quoted: date };
    expect(requestContext(model, { id, goal: "social", answers })).toMatchObject({ age: 36, afterDeductions: undefined });
    expect(requestContext(model, { id, goal: "social", answers: { ...answers, deduction: "75.43" } }).afterDeductions).toBe("881.4");
  });
  it("constrains a 529 transfer to the beneficiary's own Roth account", () => {
    const draft = addPersonalObject(model, "Account", id, { account_type: "roth_ira", owner_id: person, tax_treatment: "tax_free" });
    const choices = (beneficiary: string) => requestQuestions(draft, "education", { kind: "roth", beneficiary }).find(q => q.key === "destination")!.options;
    expect(choices(person)).toMatchObject([{ value: id }]);
    expect(choices(bank)).toEqual([]);
  });
});
