import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "vitest";
import { createFlagshipHouseholdDraft } from "../src/application/personalMvp.js";
import { exportPersonalModelJson, validatePersonalModelJson } from "../src/application/modelPortability.js";
import { importCause, importField } from "../ui/authoring/importCause.js";
import { explain } from "../ui/authoring/forecastRecovery.js";
import { historyCauses, payrollCauses, purchaseCauses, taxCauses } from "../ui/authoring/diagnosticCauses.js";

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
    "EntityEditor", "PersonalFinanceApp", "authoring/ErrorLogs", "authoring/FieldShell", "authoring/FinancialFactEditors",
    "authoring/ForecastHelp", "authoring/GuidedFields", "authoring/ImportFailures", "authoring/InsuranceSection",
    "authoring/LocalFailure", "authoring/PlanningGoals", "calm/CalmPresentation", "forecast/CashAllocation",
    "forecast/DomainMechanicsPanel", "forecast/ForecastSetupSuggestions", "forecast/HouseholdChart",
    "forecast/LoanSetupSuggestions", "forecast/MonthlyMoneyPanel", "forecast/MortgageAmortization",
    "forecast/PlanEffects", "forecast/PlanningAssumptions", "forecast/RetirementIncomeChart", "forecast/charts/FinancialChart", "forecast/details",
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
  for (const match of readFileSync("src/application/compiler/payrollAuthoring.ts","utf8").matchAll(/fail\("([^"]+)"/g))
    expect(Object.hasOwn(payrollCauses,match[1]!),match[1]).toBe(true);
  for (const file of ["personalPurchases","contributionAuthoring"]) {
    const source = readFileSync("src/application/compiler/" + file + ".ts","utf8");
    for (const match of source.matchAll(/(?:fail|new Error)\("([A-Z0-9_]+)"/g))
      expect(Object.hasOwn(purchaseCauses,match[1]!) || Object.hasOwn(payrollCauses,match[1]!),match[1]).toBe(true);
  }
  for (const match of readFileSync("src/application/compiler/contributionOpening.ts","utf8").matchAll(/\bOPENING_[A-Z_]+/g))
    expect(Object.hasOwn(historyCauses,match[0]),match[0]).toBe(true);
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
test.each(Object.entries(historyCauses))("prior usage %s has its own verified reason", (requirement,reason) => {
  const cause = explain({code:"OPENING_CONTRIBUTION_USAGE_INCOMPLETE",requirement,taxYear:"2026"},model,true);
  expect(cause.problem).toBe("2026 · " + reason);
  if (requirement === "OPENING_USAGE_SCOPE_REQUIRED") expect(cause.action).toEqual({kind:"setup",target:"historicalHolding"});
  if (requirement === "OPENING_USAGE_BOUNDARY_INVALID") expect(cause.action).toEqual({kind:"setup",target:"ytdDate"});
  if (requirement === "OPENING_USAGE_DUPLICATE_IDENTITY") expect(cause.action.kind).toBe("import");
});
test.each(Object.entries(purchaseCauses))("saved purchase %s keeps its rejected requirement", (code,reason) => {
  const issue = explain({code},model,true);
  expect(issue.problem).toBe(reason);
  expect(issue.action.kind).toBe("import");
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
  const invalid = causes(JSON.stringify({...JSON.parse(exportPersonalModelJson(model)), PRIVATE_FILE_CONTENT: true, objects: {Account: null, Income: {}, PRIVATE_COLLECTION: null}}));
  expect(invalid.join(" ")).toContain("unsupported top-level field");
  expect(invalid.join(" ")).toContain("not a list");
  expect(invalid.join(" ")).toContain("Account records");
  expect(invalid.join(" ")).toContain("Income records");
  expect(invalid.join(" ")).not.toContain("PRIVATE_");
  expect(importField("objects.Account.secret")).toBeUndefined();
});

// Stable names for individual announcement sites. Match the entire multiset,
// including repeated sites within a component. New or copied alerts need their
// own entry even when they appear in a file already covered by the inventory.
const announcements: Record<string,Record<string,string>> = {
  alert: {
    "EntityEditor": "discard-record",
    "PersonalFinanceApp": "saved-facts cash-shortfall comparison-shortfall forecast-cutoff household-shortfalls summary-shortfalls standalone-shortfalls",
    "authoring/FieldShell": "field-summary",
    "authoring/ForecastHelp": "priority-correction",
    "authoring/FinancialFactEditors": "discard-annual",
    "authoring/InsuranceSection": "discard-policy discard-event",
    "authoring/LocalFailure": "inline-repair",
    "authoring/PlanningGoals": "request-summary",
    "forecast/PlanningAssumptions": "salary-override plan-pay assumption-source payroll-election",
  },
  status: {
    "PersonalFinanceApp": "setup-stale model-notice investment-outlook forecast-lifecycle debt-balance mortgage-window forecast-boundary cash-trajectory standalone-stale standalone-cancel modeled-pay history-saved usage-scope usage-saved capacity provider-selection record-lookup trace-lookup",
    "authoring/ForecastHelp": "recovery-state undo-result",
    "authoring/PlanningGoals": "request-saved",
    "calm/CalmPresentation": "membership calculation-progress",
    "forecast/CashAllocation": "allocation-coverage spending-excess",
    "forecast/DomainMechanicsPanel": "activity-saved",
    "forecast/HouseholdChart": "household-stale household-coverage household-series",
    "forecast/MonthlyMoneyPanel": "monthly-basis scheduled-coverage",
    "forecast/MortgageAmortization": "mortgage-ending mortgage-funding mortgage-hidden mortgage-reconciliation mortgage-month",
    "forecast/PlanEffects": "activity-basis activity-progress",
    "forecast/RetirementIncomeChart": "replacement-run retirement-coverage retirement-unavailable",
    "forecast/charts/FinancialChart": "periods-unavailable keyboard-period hidden-series stale-series active-period",
    "forecast/details": "page-number",
  },
};
test("every individual alert or announcement is registered, including additional emitters in existing files", () => {
  const files = [...sources("ui",".tsx"), ...sources("app",".tsx")];
  for (const [role, inventory] of Object.entries(announcements)) {
    const expected = Object.entries(inventory).flatMap(([path,names]) => names.split(" ").map(name => "ui/" + path + ".tsx " + name));
    const found = files.flatMap(path => [...readFileSync(path,"utf8")
      .replace(/role=\{[^}]*?["'](alert|status)["'][^}]*?\}/g,'role="$1"').matchAll(/role=["'](status|alert)["'](?: data-notification="([^"]+)")?/g)]
      .filter(match => match[1] === role).map(match => path + " " + (match[2] ?? "unregistered")));
    expect(found.sort()).toEqual(expected.sort());
  }
});

test("the shared error surfaces require cause, action, target and investigation access", () => {
  const local = readFileSync("ui/authoring/LocalFailure.tsx","utf8");
  const global = readFileSync("ui/authoring/ForecastHelp.tsx","utf8");
  expect(local).toContain("repair(event.currentTarget)");
  expect(local).toContain(">{problem}</span>");
  expect(local).toContain(">Error Logs</button>");
  expect(global).toContain("issue.problem");
  expect(global).toContain("issue.remedy");
  expect(global).toContain("<RecordLinks");
  expect(global).toContain("<RecoveryButton");
  expect(global).toContain("<ErrorLogs");
});

// A shared component can hide dozens of distinct consumers behind one
// role=alert. Require registration at the actual call site as well.
test("every local editor and operation has an independently named error site", () => {
  const sites:Record<string,string> = {
    "EntityEditor": "delete-record create-record read-contributions",
    "PersonalFinanceApp": "browser-storage saved-model run-setup comparison-worker mortgage-evidence standalone-worker mortgage-terms withholding comparison-rate investment-return extra-principal current-plan contribution-policy payroll-eligibility historical-eligibility prior-readiness prior-save annual-capacity retirement-proposal retirement-date forecast-cutoff file-read",
    "authoring/FieldShell": "date-preview field-check",
    "authoring/FinancialFactEditors": "annual-conflict annual-save",
    "authoring/ImportFailures": "file-inspection",
    "authoring/InsuranceSection": "coverage insured-death",
    "authoring/PlanningGoals": "scheduled-question save-request request-dates",
    "forecast/DomainMechanicsPanel": "save-activity opening-lot",
    "forecast/ForecastSetupSuggestions": "age-target plan-start",
    "forecast/LoanSetupSuggestions": "loan-terms",
    "forecast/MonthlyMoneyPanel": "monthly-evidence",
    "forecast/PlanEffects": "activity-evidence",
  };
  const expected = Object.entries(sites).flatMap(([path,labels]) => labels.split(" ").map(label => "ui/"+path+".tsx "+label));
  const found = [...sources("ui",".tsx"),...sources("app",".tsx")].filter(path=>path!=="ui/authoring/LocalFailure.tsx")
    .flatMap(path => [...readFileSync(path,"utf8").matchAll(/<(?:LocalFailure|EditorFailure)\b(?: site="([^"]+)")?/g)]
      .map(match => path + " " + (match[1] ?? "unregistered")));
  expect(found.sort()).toEqual(expected.sort());
  expect(new Set(found.map(row => row.split(" ")[1])).size).toBe(found.length);
});
