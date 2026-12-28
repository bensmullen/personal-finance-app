import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "vitest";
import { createFlagshipHouseholdDraft } from "../src/application/personalMvp.js";
import { validatePersonalModelJson } from "../src/application/modelPortability.js";
import { importCause } from "../ui/authoring/ImportFailures.js";
import { explain } from "../ui/authoring/forecastRecovery.js";
import { payrollCauses, taxCauses } from "../ui/authoring/diagnosticCauses.js";

function sources(root: string, extension: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(file => {
    const name = root + "/" + file.name;
    return file.isDirectory() ? sources(name, extension) : name.endsWith(extension) ? [name] : [];
  });
}
const model = createFlagshipHouseholdDraft();

// Inventory includes status-only surfaces so a new actionable warning in a
// status region cannot evade review by omitting role=alert.
test("notification owners and rule producers require an explicit inventory entry", () => {
  const surfaces = [...sources("ui",".tsx"), ...sources("app",".tsx")].filter(file =>
    /role=["'](?:alert|status)["']|set\w*(?:Error|Notice|Message)\(|aria-invalid|\.error\b|\.diagnostics\b|<(?:LocalFailure|EditorFailure)\b/.test(readFileSync(file,"utf8")));
  expect(surfaces.sort()).toEqual([
    "EntityEditor", "PersonalFinanceApp", "authoring/FieldShell", "authoring/FinancialFactEditors",
    "authoring/ForecastHelp", "authoring/GuidedFields", "authoring/ImportFailures", "authoring/InsuranceSection",
    "authoring/LocalFailure", "authoring/PlanningGoals", "calm/CalmPresentation", "forecast/CashAllocation",
    "forecast/DomainMechanicsPanel", "forecast/ForecastSetupSuggestions", "forecast/HouseholdChart",
    "forecast/LoanSetupSuggestions", "forecast/MonthlyMoneyPanel", "forecast/MortgageAmortization",
    "forecast/PlanEffects", "forecast/RetirementIncomeChart", "forecast/charts/FinancialChart", "forecast/details",
  ].map(path => "ui/" + path + ".tsx").sort());
  const producers = [], categories = new Set<string>();
  for (const file of sources("src",".ts")) {
    const source = readFileSync(file,"utf8");
    if (source.includes("ruleInputInvalid")) producers.push(file);
    for (const match of source.matchAll(/taxDiagnostic\(\s*"([^"]+)"/g)) categories.add(match[1]!);
  }
  expect(producers.sort()).toEqual([
    "diagnostics/index","rules/contribution","rules/resolver","rules/tax/calculator","rules/tax/catalog",
    "rules/tax/recognition","simulation/contributions","simulation/d2/health/premiums/payrollBinding/index",
    "simulation/payrollContributions","state/index",
  ].map(path => "src/" + path + ".ts").sort());
  const routed = new Set([...Object.keys(taxCauses), "payment_funding","settlement_timing","wage_gross_to_net_withholding",
    "payroll_source_unsupported","projected_current_law","contribution_annual_facts","residence_jurisdiction_periods",
    "work_service_jurisdiction_allocations","filing_status","filing_status_conflict","filing_status_missing"]);
  expect([...categories].filter(key => !routed.has(key))).toEqual([]);
});

test.each(Object.entries(taxCauses))("tax boundary %s keeps its year and jurisdiction", (category, reason) => {
  const result = explain({ entityType: "tax_capability", category, taxYear: "2027", jurisdiction: "US:FEDERAL" },model,false);
  expect(result.problem).toBe("Federal · 2027 · " + reason);
  expect(result.action?.kind).toBe(category === "opening_tax_year" ? "setup" : "review");
  expect(result.remedy).toBeTruthy();
});
test.each(Object.entries(payrollCauses))("saved policy %s keeps its actual compiler rejection", (message, reason) => {
  const issue = explain({code: "PAYROLL_CONTRIBUTION_UNSUPPORTED",message},model,true);
  expect(issue.problem).toBe(reason);
  expect(issue.problem).not.toContain(message);
  expect(issue.action).toBeDefined();
});
test("file inspection distinguishes malformed data and missing versions without rendering arbitrary keys", () => {
  const causes = (json: string) => validatePersonalModelJson(json).issues.map(importCause);
  expect(causes("{")[0]).toContain("not valid JSON");
  expect(causes("{}")[0]).toContain("Model format");
  const invalid = causes(JSON.stringify({...model, PRIVATE_FILE_CONTENT: true, objects: {Account: null}}));
  expect(invalid.join(" ")).toContain("unsupported top-level field");
  expect(invalid.join(" ")).toContain("not a list");
  expect(invalid.join(" ")).not.toContain("PRIVATE_FILE_CONTENT");
});
