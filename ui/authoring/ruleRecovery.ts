import { annualFieldOwners, resolveAnnualFinancialFact, type AnnualField } from "../../src/application/financialFacts.js";
import type { PersonalDraft } from "../../src/application/personalMvp.js";
import type { DisplayDiagnostic } from "../entityPresentation.js";
import { diagnosticTargets, exactDiagnosticTargets } from "./diagnosticTargets.js";
import { financialField } from "./fieldContract.js";
import type { RecoveryIssue } from "./forecastRecovery.js";

const annual: Record<string, AnnualField> = {
  ROTH_CATCHUP_PRIOR_WAGES_REQUIRED: "priorYearSponsorWages",
  ROTH_FEATURE_UNAVAILABLE: "planHasRoth", ROTH_FEATURE_REQUIRED: "planHasRoth",
  PLAN_COMPENSATION_REQUIRED: "eligiblePlanCompensation", ROTH_CATCHUP_PLAN_AND_PRIOR_WAGES_REQUIRED: "planHasRoth",
  HSA_FULL_YEAR_ELIGIBILITY_AND_COVERAGE_REQUIRED: "hsaFullYearEligible", HSA_FAMILY_COVERAGE_REQUIRED: "hsaCoverage",
  HSA_FAMILY_ALLOCATION_REQUIRED: "hsaFamilyAllocation", HSA_FAMILY_ALLOCATION_EXCESS: "hsaFamilyAllocation",
  IRA_TAXABLE_COMPENSATION_REQUIRED: "taxableCompensation", IRA_FILING_STATUS_REQUIRED: "filingStatus",
  IRA_WORKPLACE_COVERAGE_REQUIRED: "workplacePlanCovered", IRA_SPOUSE_WORKPLACE_COVERAGE_REQUIRED: "spouseWorkplacePlanCovered",
  IRA_SPOUSE_RESIDENCE_REQUIRED: "livesWithSpouse", IRA_MFS_DEDUCTION_RESIDENCE_REQUIRED: "livesWithSpouse",
  ROTH_MAGI_REQUIRED: "rothMagi", IRA_DEDUCTION_MAGI_REQUIRED: "deductionMagi",
};
const titles: Record<string, string> = { roth_401k: "Roth 401(k)", traditional_401k: "Traditional 401(k)",
  employer_401k: "Employer 401(k)", after_tax_401k: "After-tax 401(k)", employee_hsa: "Employee HSA", employer_hsa: "Employer HSA",
  traditional_ira: "Traditional IRA", roth_ira: "Roth IRA" };
const qualifications: Record<string, string> = {
  HOUSEHOLD_PAYROLL_HEALTH_REQUIRES_S4: "The pay and health deduction need a verified joint payment.",
  HOUSEHOLD_BANK_INCOME_REQUIRES_QUALIFIED_ORIGINAL: "The bank deposit lacks a verified household income record.",
  INCOME_REQUIRES_QUALIFIED_ORIGINAL: "The deposit lacks a verified income record.",
  CONTRIBUTION_FACT_MONEY_INVALID: "An annual amount is negative or is not in USD.",
  IRA_USAGE_INVALID: "Prior IRA usage is negative or is not in USD.",
};
const external = "Needs a provider or additional coverage";
export function ruleRecovery(d: DisplayDiagnostic, draft: PersonalDraft): RecoveryIssue {
  const year = d.taxYear;
  const subject = d.character ? (titles[d.character] ?? "Retirement") + " contribution" :
    d.operation ?? (d.entityType === "tax_calculation" ? "Tax calculation" : "Forecast");
  const prefix = [subject, year, d.jurisdiction === "US:FEDERAL" ? "Federal" : d.jurisdiction].filter(Boolean).join(" · ") + " — ";
  const requirement = d.requirement ?? d.message ?? "";
  const targets = diagnosticTargets(draft, d);
  const has = (id: string | undefined, type: string) => targets.some(item => item.type === type && item.id === id);
  const payroll = d.positionId && has(d.positionId,"Investment") && has(d.allocationId,"PrimitiveInstance") && has(d.incomeId,"Income");
  if (d.fieldPath === "owner_id" && d.entityType === "contribution") return {
    group: external, problem: prefix + "The destination account does not identify the contributor as its owner.",
    remedy: "Verify both owners. Reconcile the saved account relationship before trying again.", action: { kind: "import" } };
  if (requirement === "Applicable catch-up deferrals must be Roth" && payroll && d.positionId) return {
    group: "Fix now", problem: prefix + "This catch-up amount requires a Roth deferral.",
    remedy: "Reduce the traditional deferral to the ordinary allowance.",
    action: { kind: "allocation", investmentId: d.positionId, field: d.method === "fixed" ? "payrollAmount" : "payrollRate" } };
  const limit = requirement === "Employee payroll contribution exceeds statutory capacity" || requirement === "Employer contribution exceeds capacity" || d.code === "CONTRIBUTION_LIMIT_APPLIED";
  const gross = requirement === "Employee contributions exceed gross payroll cash compensation";
  if (limit || gross || d.fieldPath === "taxYear") {
    const term = d.fieldPath === "taxYear";
    const rules: Record<string,string> = { "401k_additions": "plan additions", "401k_elective": "employee deferrals",
      hsa_individual: "individual HSA contributions", hsa_family: "family HSA contributions" };
    const constraints = d.ruleKind?.split(", ").map(key => rules[key]).filter(Boolean).join(" and ");
    const problem = prefix + (term ? `The saved facts cover ${d.factsYear ?? "another year"}.` :
      gross ? "Contributions exceed gross pay." : "The request exceeds the remaining annual allowance" + (constraints ? " for " + constraints : "") + ".");
    if (payroll && d.positionId && !term) return { group: "Fix now", problem, remedy: "Reduce this paycheck contribution.",
      action: { kind: "allocation", investmentId: d.positionId, field: d.method === "fixed" ? "payrollAmount" : "payrollRate" } };
    if (!term && d.positionId && has(d.positionId,"Investment") && !d.incomeId)
      return { group: "Fix now", problem, remedy: "Reduce the scheduled purchase.", action: { kind: "allocation", investmentId: d.positionId, field: "purchaseAmount" } };
    if (!term) return { group: external, problem, remedy: "Reconcile the missing contribution schedule in the saved model.", action: { kind: "import" } };
    return { group: "Fix now", problem, remedy: "Review the simulation window against the recorded years.", action: { kind: "setup", target: "simulationStart" } };
  }
  if (requirement === "CONTRIBUTION_LAW_YEAR_UNAVAILABLE") return { group: external, problem: prefix + "Annual limits are unavailable.",
    remedy: "Shorten the forecast to covered years. Law cannot be edited here.", action: { kind: "setup", target: "simulationEnd" } };
  if (requirement === "CONTRIBUTION_AGE_REQUIRED" && d.personId) {
    const people = exactDiagnosticTargets(draft,d.personId,"date_of_birth");
    if (people.length === 1 && people[0]?.editable && people[0].type === "Person") return { group: "Fix now",
      problem: prefix + "Year-end age is unknown.", remedy: "Check the birth date.", action: { kind: "entity", target: people[0] } };
  }
  const field = Object.hasOwn(annual, requirement) ? annual[requirement] : undefined;
  if (field) {
    if (year && /^\d{4}$/.test(year) && Number(year) >= 2026 && Number(year) <= 9998 && d.personId && has(d.personId,"Person") && d.householdId && has(d.householdId,"Household")
      && (!annualFieldOwners[field].sponsor || d.sponsorId)) {
      const scope = { personId: d.personId, householdId: d.householdId, taxYear: Number(year), ...(d.sponsorId ? { sponsorId: d.sponsorId } : {}) };
      const resolved = resolveAnnualFinancialFact(draft, field, scope);
      if (requirement === "ROTH_FEATURE_UNAVAILABLE" || requirement === "ROTH_FEATURE_REQUIRED") {
        if (resolved.value === false) return { group: "Fix now", problem: prefix + "This plan’s annual record says Roth is unavailable.",
          remedy: "Check the plan record or change the election.", action: { kind: "annual", field, scope } };
        if (payroll && d.positionId && d.sponsorId) return { group: "Fix now",
          problem: prefix + (requirement === "ROTH_FEATURE_REQUIRED" ? "Roth availability needs verified plan terms." : "The scenario excludes Roth contributions."),
          remedy: "Review this plan’s assumption or annual record.",
          action: { kind: "assumptions", workplace: { personId: d.personId, sponsorId: d.sponsorId, year: Number(year), investmentId: d.positionId } } };
      }
      const actual = field === "planHasRoth" && resolved.value === true ? "priorYearSponsorWages"
        : field === "hsaFullYearEligible" && resolved.value === true ? "hsaCoverage" : field;
      const label = financialField(annualFieldOwners[actual].fieldKey).label;
      const reason = requirement.endsWith("_EXCESS") ? "exceeds the family limit" : resolved.status === "true_conflict" ? "has conflicting sources" :
        actual === "hsaFullYearEligible" && resolved.value === false ? "is not met" : "is not established";
      return { group: "Fix now", problem: prefix + label + " " + reason + ".", remedy: actual === "eligiblePlanCompensation" ? "Confirm eligible pay from the plan record." : "Check this year’s records.",
        action: { kind: "annual", field: actual, scope } };
    }
    return { group: external, problem: prefix + financialField(annualFieldOwners[field].fieldKey).label + " has no unique verified scope.",
      remedy: "Reconcile the person, plan and year with the source.", action: { kind: "import" } };
  }
  if (d.fieldPath === "taxableBaseEquality" || d.fieldPath === "adjustedGrossIncomeEquality") return {
    group: external, problem: prefix + (d.fieldPath === "taxableBaseEquality" ?
      "Taxable income has no verified gross-income basis." : "Adjusted gross income is unverified."),
    remedy: "Use recorded balances. Ask the source owner to verify the tax basis.", action: {kind:"review"} };
  const known = Object.hasOwn(qualifications,requirement) ? qualifications[requirement] : undefined;
  const readable = /^[a-zA-Z][a-zA-Z0-9 ()’,.'/:+-]{2,154}$/.test(requirement) && !/[a-f0-9]{8}-/i.test(requirement);
  const reason = known ?? (readable && d.entityType ? requirement.replace(/[.]?$/, ".") :
    "The evaluator did not identify the rejected fact" + (d.fieldPath ? " for " + d.fieldPath.replaceAll("_"," ") : "") + ".");
  if (d.entityType === "payroll_health" || known && requirement.includes("ORIGINAL") || requirement.includes("REQUIRES_S4"))
    return { group: external, problem: prefix + reason, remedy: "Keep recorded balances. Ask the provider to verify this payment.", action: { kind: "sources" } };
  if (requirement.startsWith("Withholding") || requirement.includes("withholding elections"))
    return { group: "Fix now", problem: prefix + reason, remedy: "Check the paycheck against confirmed elections.", action: { kind: "paycheck" } };
  return { group: external, problem: prefix + reason, remedy: "Keep your entries. Report this rule check with its request number.", action: { kind: "review" } };
}
