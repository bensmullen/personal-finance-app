import { activityChoices } from "./activityChoices.js";
import { activityHoldingId, domainActivities } from "../../src/application/investmentActivity.js";
import { forecastSchedules } from "../../src/application/compiler/forecastSchedules.js";
import { historyCauses, payrollCauses, purchaseCauses, taxProblem } from "./diagnosticCauses.js";
import type { AnnualField } from "../../src/application/financialFacts.js";
import type { FactScope } from "../../src/application/factResolution.js";
import { ruleRecovery } from "./ruleRecovery.js";
import { resolveHouseholdScope } from "../../src/application/compiler/shared.js";
import type { EditorIssue, PersonalDraft, PersonalSessionSettings } from "../../src/application/personalMvp.js";
import { currentPlan } from "../../src/application/forecastSetup.js";
import { objectEntries, type DisplayDiagnostic } from "../entityPresentation.js";
import { diagnosticSummary } from "./diagnosticSummary.js";
import { diagnosticTargets, type DiagnosticTarget } from "./diagnosticTargets.js";
import { entityField, financialField } from "./fieldContract.js";

export type RecoveryAction =
  | { kind: "annual"; field: AnnualField; scope: FactScope }
  | { kind: "history"; id: string }
  | { kind: "allocation"; investmentId: string; field: string }
  | { kind: "comparison"; field: string }
  | { kind: "activity"; eventId: string; holdingId: string; field: string }
  | { kind: "schedule"; id: string; goal:"draw"|"premium"; field: string }
  | { kind: "review" }
  | { kind: "assumptions"; workplace?: { personId: string; sponsorId: string; year: number; investmentId: string } }
  | { kind: "setup"; target: string }
  | { kind: "entity"; target: DiagnosticTarget }
  | { kind: "filing"; personId: string; year: string }
  | { kind: "import" | "sources" | "retry" | "mortgage" | "contributions" | "funding" | "people" | "paycheck" | "accounts" };
export const groups = ["Fix now", "Needs a provider or additional coverage", "Partial calculation"] as const;
export type RecoveryIssue = {
  key?: string;
  group: typeof groups[number];
  problem: string;
  remedy: string;
  action: RecoveryAction;
  evidence?: DisplayDiagnostic;
};
type Diagnostic = DisplayDiagnostic & { readonly severity?: string };
type Setup = { target: string; message: string };
export type RecoveryInput = {
  draft: PersonalDraft;
  issues: readonly EditorIssue[];
  settings: PersonalSessionSettings;
  settingsProblem: string | undefined;
  missing: readonly Setup[];
  available: boolean;
  pending: boolean;
  lifecycle: string;
  diagnostics: readonly Diagnostic[];
  shortfalls: number;
  payments?: readonly import("../../src/application/householdProjection.js").HouseholdLiquidityShortfallReadModel[];
  stopped: boolean;
  workerMessage?: string | undefined;
};
const [fix, external, partial] = groups;
const setup = (target: string): RecoveryAction => ({ kind: "setup", target });
const sources: RecoveryAction = { kind: "sources" };
const machine = /[0-9a-f]{8}-[0-9a-f-]{27,}|\b[A-Z0-9]+_[A-Z0-9_]+\b/i;
const plain = (text: string, fallback: string) => machine.test(text) ? fallback : text;

export function settingsTarget(draft: PersonalDraft, settings: PersonalSessionSettings) {
  if (!settings.asOf) return "asOf";
  if (!settings.dataCutoff || settings.dataCutoff > settings.asOf) return "dataCutoff";
  if (!/^[A-Z]{3}$/.test(settings.baseCurrency)) return "baseCurrency";
  const plan = currentPlan(draft);
  if (!plan) return "plan";
  if (!settings.simulationStart.endsWith("-01") || settings.simulationStart < String(plan.start_date)) return "simulationStart";
  return "simulationEnd";
}

export function explain(d: Diagnostic, draft: PersonalDraft, blocking: boolean): RecoveryIssue {
  const code = d.code ?? "";
  const category = d.category ?? "";
  const year = d.taxYear;
  if (code === "PAY_OVERRIDE_STALE" || code === "PAY_OVERRIDE_SOURCE_MISSING")
    return { group: fix, problem: code === "PAY_OVERRIDE_STALE" ? "The salary behind a pay override changed." : "The salary behind a pay override is missing.",
      remedy: "Review the affected year and update or remove its override.", action: { kind: "assumptions" } };
  if (code === "PLANNING_ASSUMPTION_INVALID")
    return { group: fix, problem: "The saved planning configuration is invalid or duplicated.",
      remedy: "Import the corrected plan with one set of assumptions.", action: { kind: "import" } };
  if (code === "RULE_INPUT_INVALID" || code === "CONTRIBUTION_LIMIT_APPLIED" || category === "contribution_annual_facts" && d.requirement)
    return ruleRecovery(d, draft);
  const tax = taxProblem(d);
  if (tax) return { group: partial, problem: tax,
    remedy: category === "opening_tax_year" ? "Start on January 1 to include the full year." :
      "Use recorded balances. Verify tax coverage before relying on after-tax totals.",
    action: category === "opening_tax_year" ? setup("simulationStart") : { kind: "review" } };
  if (code === "OPENING_CONTRIBUTION_USAGE_INCOMPLETE" && d.fieldPath === "OPENING_USAGE_SCOPE_INCOMPLETE")
    return ruleRecovery(d, draft);
  if (code === "OPENING_CONTRIBUTION_USAGE_INCOMPLETE" && !d.requirement)
    return {group:external,problem:[year,historyCauses[code]].filter(Boolean).join(" · "),
      remedy:"Check the prior totals against the opening date.",action:setup("ytdDate")};
  if (code === "OPENING_CONTRIBUTION_USAGE_INCOMPLETE" && d.requirement && Object.hasOwn(historyCauses,d.requirement)) {
    const problem = [year,historyCauses[d.requirement]].filter(Boolean).join(" · ");
    if (["OPENING_USAGE_SCOPE_REQUIRED","OPENING_USAGE_SCOPE_INCOMPLETE","HISTORICAL_SCOPE_CONFLICT"].includes(d.requirement))
      return {group:fix,problem,remedy:"Check historical eligibility for this year.",action:setup("historicalHolding")};
    if (["OPENING_CONTRIBUTION_USAGE_REQUIRED","OPENING_USAGE_BOUNDARY_INVALID","OPENING_USAGE_SCOPE_CHANGED","OPENING_USAGE_CONFIRMATION_REQUIRED"].includes(d.requirement))
      return {group:fix,problem,remedy:"Check the boundary and confirm prior totals, including zero.",action:setup("ytdDate")};
    return {group:external,problem,remedy:"Reconcile the saved history before importing corrections.",action:{kind:"import"}};
  }
  if (Object.hasOwn(purchaseCauses,code) || Object.hasOwn(payrollCauses,code))
    return {group: external, problem: purchaseCauses[code] ?? payrollCauses[code]!,
      remedy: "Reconcile the saved contribution policy with its source before importing corrections.", action:{kind:"import"}};
  if ((d.entityType === "domain_mechanics" || code === "D1B_DOMAIN_UNSUPPORTED") && d.requirement) {
    const targets = diagnosticTargets(draft,d);
    const owner = targets.find(row => row.id === d.entityId);
    const problem = [owner?.objectType ? owner.label : d.operation, d.at?.slice(0,10),d.requirement].filter(Boolean).join(" · ");
    if (owner?.type === "ForecastSchedule" && d.fieldPath) {
      const schedule = forecastSchedules(draft).find(row => row.id === owner.id);
      if (schedule) return {group:fix,problem,remedy:"Correct the estimate and apply it again.",
        action:{kind:"schedule",id:schedule.id,goal:schedule.goal,field:d.fieldPath}};
    }
    if (owner?.type === "Event") {
      const rows = domainActivities(draft);
      const matches = rows.filter(row => row.event.event_id === owner.id);
      const activity = matches.length === 1 ? matches[0] : undefined;
      const holdingId = activity && activityHoldingId(rows,activity);
      const holdings = objectEntries(draft,"Investment").filter(row => row.investment_id === holdingId);
      const accounts = objectEntries(draft,"Account").filter(row => row.account_id === holdings[0]?.account_id);
      if (typeof holdingId === "string" && holdings.length === 1 && accounts.length === 1 &&
          activityChoices("investment",holdings[0],accounts[0]).available.some(([kind]) => kind === activity?.terms.kind)) {
        const fields: Record<string,string> = { DOMAIN_QUANTITY_UNAVAILABLE:"operationUnits",DOMAIN_QUANTITY_REQUIRED:"operationUnits",
          DOMAIN_OPTION_CONTRACTS_INVALID:"operationUnits", DOMAIN_LOT_DATE_INVALID:"operationDate", DOMAIN_OPTION_EXPIRATION_INVALID:"operationDate",
          DOMAIN_INSUFFICIENT_CASH:activity?.terms.kind === "call_exercise" ? "operationUnits" : "operationAmount",
          DOMAIN_ROLLOVER_RECEIPT_REQUIRED:"linkedDistribution",
          DOMAIN_AMOUNT_INVALID:"operationAmount",DOMAIN_PURCHASE_PRICE_MISMATCH:"operationAmount",DOMAIN_REINVESTMENT_PRICE_MISMATCH:"operationUnits",
          DOMAIN_FUNDING_ACCOUNT_UNSUPPORTED:"operationFunding",DOMAIN_RETIREMENT_DESTINATION_REQUIRED:"operationDestination" };
        const field = d.fieldPath && ["replacementCash","operationFunding","operationOrder","operationDate","operationUnits","operationAmount","operationAcceptance","operationDestination"].includes(d.fieldPath)
          ? d.fieldPath : Object.hasOwn(fields,code) ? fields[code] : undefined;
        if (field) return {group:fix,problem,remedy:"Check the scheduled " + financialField(field).label.toLowerCase() + ".",
          action:{kind:"activity",eventId:owner.id,holdingId,field}};
      }
    }
    return {group:external, problem, remedy:"Verify the original terms. Import corrections for read-only activity.", action:{kind:"import"}};
  }
  if (code === "PAYROLL_CONTRIBUTION_UNSUPPORTED") return { group: external,
    problem: d.message === "PAYROLL_GROSS_SALARY_OWNER_REQUIRED" && d.requirement && /^[A-Za-z ]+$/.test(d.requirement)
      ? d.requirement + "." : Object.hasOwn(payrollCauses, d.message ?? "") ? payrollCauses[d.message!]! : "The saved payroll policy could not be compiled.",
    remedy: "Check the original plan terms before importing a corrected policy.", action: { kind: "import" } };
  const comparison: Record<string,[string,string]> = {
    RETIREMENT_DATE_INVALID: ["New retirement date", "The alternative retirement date is invalid."],
    SCENARIO_RATE_INVALID: ["Annual growth / return","The alternative rate is not an exact percentage."],
    SCENARIO_ASSUMPTION_VALUE_INVALID: ["Annual growth / return","The comparison assumption is invalid."],
    SCENARIO_FUNDING_POLICY_INCOMPLETE: ["Funding target","The alternative has no complete payment route."],
    SCENARIO_FUNDING_POLICY_INVALID: ["Funding account to add","The alternative funding order is invalid."],
    EXTRA_PRINCIPAL_DATE_INVALID: ["Extra principal date","The proposed additional payment date is invalid."],
    EXTRA_PRINCIPAL_AMOUNT_INVALID: ["Extra principal amount","The proposed additional payment amount is invalid."],
  };
  if (Object.hasOwn(comparison,code)) {
    const [field,problem] = comparison[code]!;
    return {group: fix,problem,remedy: "Review " + field.toLowerCase() + " and compare again.",action:{kind:"comparison",field}};
  }
  const sourceRequirement: Record<string,string> = {
    original: "A published original or complete household inventory is missing.",
    bank_signer: "The bank has no independently authorized signer for these records.",
    law: "The required tax or premium rules are unpublished for this period.",
    legal_authority: "Verified plan, custodian or legal authority is missing.",
    health_inventory: "The health publication does not cover every household member.",
    loan_payment_account: "The saved loan payment accounts disagree with the lender and bank records.",
    cash_priority: "The publisher and forecast specify different cash priorities.",
    legacy_heloc: "This legacy credit line has no supported servicing and replay route.",
    legacy_ira: "This legacy IRA lacks a verified posting route.",
    "529_plan_transfer": "This 529 transfer lacks a verified posting route.",
  };
  if (d.operation === "Published source selection" && d.requirement && Object.hasOwn(sourceRequirement,d.requirement))
    return {group:external,problem:sourceRequirement[d.requirement]!, action:sources,
      remedy:"Keep recorded balances. Ask the provider to verify this publication."};
  const publication: Record<string, string> = {
    HOUSEHOLD_MEDICARE_SELECTION_INCOMPLETE: "The Medicare publication lacks a complete household month selection.",
    HOUSEHOLD_MEDICARE_SELECTION_MISMATCH: "The selected Medicare events differ from the published months.",
    RETIREMENT_HISTORY_INCOMPLETE: "Retirement history lacks a complete record of activity and revisions since commencement.",
    RETIREMENT_HISTORY_SOURCE_CHANGED: "The retirement publisher changed the selected records or authority during the run.",
    RETIREMENT_HISTORY_GUARD_UNSUPPORTED: "The publisher cannot verify that the retirement history is still current.",
    RETIREMENT_HISTORY_PUBLISHER_UNAVAILABLE: "The selected retirement history provider is unavailable.",
    HOUSEHOLD_SOURCE_PUBLISHER_UNAVAILABLE: "The selected provider is unavailable. This worker has no registered publisher for it.",
    HOUSEHOLD_SOURCE_ADDRESS_INVALID: "The publisher or run reference is malformed.",
    HOUSEHOLD_SOURCE_RUN_REQUIRED: "The publication needs a run reference.",
    HOUSEHOLD_SOURCE_RUN_MISMATCH: "The selected publication belongs to a different run.",
    HOUSEHOLD_SOURCE_SCENARIO_UNPUBLISHED: "The publisher has no matching source set for this alternative, model and forecast basis.",
    HOUSEHOLD_SOURCE_COMPARISON_INCOMPATIBLE: "The plans do not share compatible published evidence.",
    HOUSEHOLD_SOURCE_SELECTION_CONFLICT: "The forecast combines a saved source set with separately selected originals.",
    HOUSEHOLD_SOURCE_SELECTION_CHANGED: "Published sources changed during calculation.",
    HOUSEHOLD_SOURCE_HOUSEHOLD_UNSUPPORTED: "The provider does not cover this household.",
    HOUSEHOLD_SOURCE_HISTORICAL_BASIS_UNSUPPORTED: "The provider cannot verify this historical basis.",
    HOUSEHOLD_SOURCE_SET_INCOMPLETE: "The published set lacks required household records.",
  };
  if (Object.hasOwn(publication, code)) return { group: external, action: sources, problem: publication[code]!,
    remedy: "Check the published run with the provider. Recorded balances remain available." };
  if (/RMD.*UNSUPPORTED/.test(code) || code === "HOUSEHOLD_SOURCE_ROUTE_UNSUPPORTED" && /RMD/.test(d.message ?? "")) return {
    group: external, action: sources, problem: "Actual required minimum distributions cannot be funded here.",
    remedy: "Keep using recorded balances. A projection cannot prove a withdrawal or bank settlement. Ask the provider for verified retirement and bank records." };
  if (code === "RETIREMENT_HISTORY_SCOPE_MISMATCH")
    return { group: external, action: sources, problem: "The published records do not cover this run or scenario.",
      remedy: "Check the published run, household, dates and cutoff with the provider. Recorded balances can still be reviewed." };
  if (/^(HOUSEHOLD_SOURCE_|RETIREMENT_HISTORY_|HOUSEHOLD_MEDICARE_|MEDICARE_ROUTE_)|PUBLISHER|SOURCE_(UNAVAILABLE|REVOKED|INCOMPLETE)|BANK_AUTHORITY/.test(code)) {
    const subject = code.startsWith("RETIREMENT") ? "Retirement history" : code.includes("MEDICARE") ? "Medicare payment coverage" : "Published financial records";
    return { group: external, action: sources,
      problem: code.includes("PUBLISHER") ? "The selected provider is unavailable. This forecast cannot use its records." :
        subject + (code.includes("CHANGED") ? " changed during calculation." : " could not be verified for this plan."),
      remedy: "Recorded balances remain available. Check the provider and run reference with the issuer. Only an installed provider can supply verified records." };
  }
  if (/CONTRIBUTION_LAW_YEAR_UNAVAILABLE|Contribution facts do not cover/.test(d.message ?? "") || /LAW_YEAR|LAW_UNAVAILABLE|TAX_RULE_UNAVAILABLE/.test(code))
    return { group: external, problem: "The forecast reached a year without required rules or eligibility records.",
      remedy: "Use a shorter supported period or wait for verified annual coverage. Changing personal amounts cannot supply missing law.", action: setup("simulationEnd") };
  if (/HORIZON|MONTHS_MISMATCH/.test(code)) return { group: fix, problem: "The forecast dates do not cover whole months.",
    remedy: "Choose month starts within Current Plan, with the end after the start.", action: setup("simulationEnd") };
  if (/^EXECUTION_OWNER/.test(code)) {
    const debt = /liability/i.test(d.entityType ?? "");
    return { group: fix, problem: "The " + (debt ? "debt" : "investment") + " owner is outside the selected household.",
      remedy: "Choose the household member responsible for these accounts.", action: setup(debt ? "debtOwner" : "investmentOwner") };
  }
  if (/^CASH_(EXECUTION_ACCOUNT|ACCOUNT_AMBIGUOUS)/.test(code)) return { group: fix, problem: "Income has no eligible receiving account.",
    remedy: "Choose a household cash account for income without separate deposit instructions.", action: setup("cashAccount") };
  if (code === "MORTGAGE_REFINANCE_UNSUPPORTED") return { group: fix, problem: "The saved refinance cannot run with these terms.",
    remedy: "Review the scheduled replacement. Only a fixed monthly refinance without cash out, fees or escrow is supported.", action: { kind: "mortgage" } };
  if (/^LIABILITY_FUNDING_ACCOUNT/.test(code) && d.fieldPath === "fundingAccountId" &&
    objectEntries(draft, "Liability").some(item => item.liability_id === d.entityId && item.liability_type === "mortgage"))
    return { group: fix, problem: "This mortgage has no eligible payment account.",
      remedy: "Select the bank account that pays this loan.", action: setup("mortgage:" + d.entityId + ":mortgageFunding") };
  if (/^LIABILITY_(MATURITY_SCHEDULE_MISMATCH|EXECUTION_PROFILE_REQUIRED)/.test(code) && d.entityId &&
    objectEntries(draft, "Liability").some(item => item.liability_id === d.entityId && item.liability_type === "mortgage"))
    return { group: fix, problem: "The mortgage schedule is missing or conflicts with maturity.",
      remedy: "Check the first payment and original number of payments against the contract.", action: setup("mortgage:" + d.entityId + ":paymentAnchor") };
  if (/^RETIREMENT_BINDING/.test(code)) return { group: fix, problem: "The retirement date and selected income event do not match.",
    remedy: "Check the saved retirement event and its date. Import corrected records if the relationship is missing.", action: setup("retirementEvent") };
  if (category === "payment_funding") return { group: fix, problem: "Tax payment and refund funding is missing for " + (year ?? "this year") + ".",
    remedy: "Choose payment and refund accounts.", action: setup("taxSetup") };
  if (category === "settlement_timing") return { group: fix,
    problem: [d.jurisdiction?.replace("US:FEDERAL","Federal").replace("US:NY","New York"),year,"The final tax settlement date is missing."].filter(Boolean).join(" · "),
    remedy: "Confirm the payment or refund date.", action: setup(d.jurisdiction ? "tax:" + d.jurisdiction + ":date" : "taxSetup") };
  if (category === "contribution_annual_facts") return { group: partial, problem: "Contribution eligibility is missing for " + (year ?? "this year") + ".",
    remedy: "Affected contributions were skipped. Check the annual income, plan and coverage records for that year.", action: { kind: "contributions" } };
  if (code === "PAYROLL_WITHHOLDING_INVALID") return { group: fix, problem: plain(d.message ?? "", "") || "The paycheck election could not be verified.",
    remedy: "Check the salary owner, receiving bank and effective dates. Import verified corrections for invalid saved records.", action: { kind: "paycheck" } };
  if (category === "wage_gross_to_net_withholding") {
    const salary = objectEntries(draft, "Income").find(item => item.income_id === d.entityId && item.income_type === "salary");
    const eligible = salary?.frequency === "monthly" && salary.gross_or_net === "gross";
    return { group: eligible ? fix : partial,
      problem: (salary ? plain(String(salary.source), "This salary") : "Gross wages") + " · Take-home pay is incomplete for " + (year ?? "this year") + ".",
      remedy: eligible ? "Check the bank, dates and withholding for each jurisdiction against the paycheck. Enter only confirmed elections." :
        "Review the salary source. Net deposits require monthly gross pay and verified withholding for each jurisdiction.",
      action: { kind: "paycheck" } };
  }
  const summary = diagnosticSummary(d, draft);
  const problem = plain(summary.problem, "The forecast could not use a recorded input.");
  const remedy = plain(summary.remedy, "Review the affected records with the provider.");
  if (category.startsWith("filing_status")) {
    if (category !== "filing_status" && year && /^\d{4}$/.test(year) && Number(year) >= 2026 && Number(year) <= 9998 && d.entityId && diagnosticTargets(draft,d)[0]?.objectType === "Person")
      return { group: fix, problem, remedy, action: { kind: "filing", personId: d.entityId, year } };
    return { group: external, problem, remedy: "Import corrected annual filing records for this household.", action: { kind: "import" } };
  }
  if (/residence_jurisdiction_periods|work_service_jurisdiction_allocations/.test(category))
    return { group: external, problem, remedy, action: { kind: "import" } };
  if (d.entityId && (d.fieldPath || category === "payroll_source_unsupported")) {
    const [target] = diagnosticTargets(draft, d);
    // The existing managed return controls support explicit clearing only.
    // They intentionally have no authoring metadata for setting a new value.
    if (target?.objectType === "Investment" && (target.field === "volatility" || target.field === "expected_return") &&
      objectEntries(draft, "Investment").some(item => item.investment_id === target.id && item[target.field!] != null)) {
      const field = target.field === "volatility" ? "volatility" : "direct expected return";
      return { group: fix, problem: plain(target.label, "This holding") + " has stored " + field + " that this forecast cannot use.",
        remedy: "Review the stored value. Clear it and save only if you intend to remove it.", action: { kind: "entity", target } };
    }
    if (target?.editable && target.objectType && target.field && (target.objectType === d.entityType || category === "payroll_source_unsupported" || !d.entityType)) {
      const label = entityField(target.field, target.objectType)?.label ?? "recorded value";
      return { group: fix, problem, remedy: "Review " + label + " for " + plain(target.label, target.objectType) + ". " + remedy, action: { kind: "entity", target } };
    }
  }
  if (category === "projected_current_law") return { group: partial, problem, remedy, action: { kind: "review" } };
  if (/UNSUPPORTED|UNAVAILABLE/.test(code) || blocking) return { group: external, problem,
    remedy: /below|retry/.test(remedy) ? "Check the records with their supplier. Keep your entries and import corrections only when verified." : remedy,
    action: { kind: "import" } };
  return { group: partial, problem, remedy, action: { kind: "review" } };
}

/** A broken membership link invalidates the choices derived from it. Diagnose
 * the relationship before directing anyone to an empty account/owner list. */
export function membershipIssue(draft: PersonalDraft): RecoveryIssue | undefined {
  const scope = resolveHouseholdScope(draft);
  if (scope.status === "compiled") return;
  const evidence = scope.diagnostics[0];
  const household = objectEntries(draft, "Household")[0];
  const omitted = evidence?.code === "HOUSEHOLD_MEMBERSHIP_CONTRADICTION" && Array.isArray(household?.members) &&
    !household.members.some(id => String(id).toLowerCase() === evidence.entityId);
  const [target] = evidence ? diagnosticTargets(draft, omitted ?
    { entityId: String(household?.household_id), fieldPath: "members" } : evidence) : [];
  const identityProblems: Record<string, string> = {
    DUPLICATE_EXECUTABLE_IDENTITY: evidence?.fieldPath === "members" ? "The household lists the same member twice." : "Multiple records share the same identity.",
    HOUSEHOLD_MEMBER_REFERENCE_NOT_FOUND: "A household member has no matching person record.",
    CANONICAL_ID_INVALID: "A household or person record has no valid identifier.",
    HOUSEHOLD_MEMBERS_EMPTY: "The household lists no members.",
    HOUSEHOLD_MEMBERS_INVALID: "Household membership is not a list of people.",
    HOUSEHOLD_MEMBER_REFERENCE_INVALID: "The household lists an invalid person identifier.",
    HOUSEHOLD_MEMBERSHIP_CONTRADICTION: omitted ? "A person is missing from the household member list." : "A listed member does not point back to this household.",
  };
  if (evidence && (evidence.code === "HOUSEHOLD_MEMBER_REFERENCE_NOT_FOUND" || evidence.code === "CANONICAL_ID_INVALID" ||
    evidence.code === "DUPLICATE_EXECUTABLE_IDENTITY" && evidence.fieldPath !== "members"))
    return { group: external, problem: identityProblems[evidence.code]!, remedy: "Import the original household with distinct, matching person records.",
      action: { kind: "import" }, evidence };
  const problem = evidence?.code === "HOUSEHOLD_SELECTION_AMBIGUOUS" ? "The forecast needs exactly one household." :
    identityProblems[evidence?.code ?? ""] ?? "The household owner could not be verified.";
  const record = target && target.objectType && target.field && target.editable;
  return { group: fix, problem,
    remedy: record && target ? "Review the household link for " + plain(target.label, "this record") + " against your records." :
      "Check Household & People. Import corrected records if identities are missing, duplicated or read-only.",
    action: record && target ? { kind: "entity", target } : { kind: "people" }, ...(evidence ? { evidence } : {}) };
}

export function workerProblem(message?: string) {
  switch (message) {
    case "Forecast periods do not match the requested window. Recalculate to retry.": return "Returned periods differ from the requested window.";
    case "Forecast source qualifications do not match. Recalculate to retry.": return "The worker returned mismatched source qualifications.";
    case "Worker execution is unavailable. The browser could not start a worker.": return "The browser could not start a calculation worker.";
    case "Worker execution is unavailable. The browser could not send the request.": return "The browser could not send this calculation request.";
    case "The browser could not decode the forecast response.":
    case "The forecast worker exceeded the calculation deadline.":
    case "The forecast worker stopped without a result.": return message;
    default: return "The worker stopped without identifying the failed calculation.";
  }
}

/** One pass over current evidence. Keep source books, results and raw messages out of the recovery state. */
export function forecastRecovery(input: RecoveryInput): RecoveryIssue[] {
  const { draft, settings, settingsProblem, issues, missing, pending, available, lifecycle } = input;
  const membership = membershipIssue(draft);
  if (membership && !issues.length) return [membership];
  const buckets: RecoveryIssue[][] = [[], [], []];
  const seen = new Set<string>();
  function add(key: string, issue: RecoveryIssue) {
    if (seen.has(key)) return;
    seen.add(key);
    buckets[groups.indexOf(issue.group)]!.push({ ...issue, key });
  }
  if (membership) add("membership", membership);
  if (settingsProblem) {
    const target = settingsTarget(draft, settings);
    const remedy = target === "plan" ? "Review Current Plan. If the plan is missing, import a model with one enabled plan." :
      target === "baseCurrency" ? "Enter the recorded three-letter currency code." :
      target === "dataCutoff" || target === "asOf" ? "Choose an opening date and a data cutoff no later than that date." :
      "Use the first of a month within Current Plan. The end is excluded.";
    const problem = target === "dataCutoff" && settings.dataCutoff > settings.asOf
      ? "Data cutoff is after the opening date." : plain(settingsProblem, "Check the forecast dates and currency.");
    add(target, { group: fix, problem, remedy, action: setup(target) });
  }
  for (const issue of issues) {
    const key = JSON.stringify([issue.objectType, issue.objectId, issue.recordIndex, issue.field, issue.message]);
    const evidence = { operation: "Saved model validation",
      ...(issue.requirement ? { requirement:issue.message, code:"FIELD_" + issue.requirement.toUpperCase() } : {}),
      ...(issue.recordIndex !== undefined ? {recordIndex:issue.recordIndex} : {}), ...(issue.objectId ? { entityId: issue.objectId } : {}),
      ...(issue.objectType ? { entityType: issue.objectType } : {}), ...(issue.field ? { fieldPath: issue.field } : {}) };
    if (seen.has(key)) continue;
    const target = issue.objectId ? diagnosticTargets(draft, { entityId: issue.objectId, ...(issue.field ? { fieldPath: issue.field } : {}) })[0] : undefined;
    const readableField = issue.field?.replace(/_id$/, " identifier").replaceAll("_"," ").replace(/^./, letter => letter.toUpperCase());
    const label = issue.field && issue.objectType ? entityField(issue.field, issue.objectType)?.label ?? readableField : readableField;
    const reason = issue.requirement === "required" ? "is missing" : issue.requirement === "decimal" ? "needs an exact decimal" :
      issue.requirement === "uuid" ? "must be a valid UUID" : "failed validation";
    const name = !target?.objectType && issue.recordIndex !== undefined ? (issue.objectType ?? "Record") + " " + (issue.recordIndex + 1) :
      plain(target?.label ?? "Saved plan", "Saved plan");
    const problem = name + " · " + (label ?? "Recorded fact") + " " + reason + ".";
    add(key, target?.editable && target.objectType === issue.objectType ?
      { evidence, group: fix, problem, remedy: "Correct the recorded value and save changes to refresh the forecast.", action: { kind: "entity", target } } :
      { evidence, group: external, problem, remedy: "This fact cannot be overwritten here. Import corrected records from the original source.", action: { kind: "import" } });
  }
  if (membership) return buckets.flat();
  for (const item of missing) add(JSON.stringify([item.target,item.message]), { group: fix, problem: plain(item.message, "Check forecast setup."),
    remedy: item.target === "lawScenario" ? "This is a forecast assumption. Leave it off if you do not accept it." : "The forecast waits for this choice.", action: item.target === "accounts" ? { kind: "accounts" } : setup(item.target) });
  if (!pending && !settingsProblem && !issues.length && !missing.length) {
    const failed = lifecycle === "error" || lifecycle === "cancelled";
    const blocked = lifecycle === "unsupported" || input.stopped;
    if (!available) add("setup", { group: fix, problem: "The forecast request could not be prepared.",
      remedy: "Review and apply the plan setup. If this continues, keep your model and report the technical details.", action: setup("apply") });
    else if (failed || (blocked && !input.diagnostics.length)) add("worker", { group: fix,
      problem: lifecycle === "cancelled" ? "Calculation was cancelled." :
        workerProblem(input.workerMessage),
      remedy: "Retry with these inputs. If it stops again, keep your model and report the technical details.", action: { kind: "retry" } });
    else {
      for (const d of input.diagnostics) {
        // An explicitly accepted law projection is a basis disclosure in
        // Forecast details, not an error for each covered year.
        if (d.category === "projected_current_law" && lifecycle === "completed" && d.severity !== "error") continue;
        const key = diagnosticIdentity(d);
        if (!seen.has(key)) add(key, { ...explain(d, draft, blocked), evidence: d });
      }
      for (const payment of input.payments ?? []) {
        const source = payment.mortgageFunding;
        const evidence = { operation: "Payment funding", at: payment.evaluatedAt, code: "FUNDING_SHORTFALL",
          ...(source ? { entityId: source.liabilityId, relatedIds: source.fundingAccountIds } : {}) };
        const purpose = payment.origin === "extra_principal" ? "Extra principal" : payment.origin === "required_debt_service" ? "Debt payment" : "Payment";
        add(JSON.stringify([payment.evaluatedAt,payment.kind === "proposal" ? payment.claimId : payment.constraintId,payment.fundingPolicyId]),
          { group: partial, problem: purpose + " on " + payment.evaluatedAt.slice(0,10) + " exceeds available funding.",
            remedy: "Check modeled cash and payment sources.", evidence, action: { kind: "funding" } });
      }
      if (input.shortfalls && !input.payments?.length) add("shortfalls", { group: partial, problem: input.shortfalls + " modeled payments could not be fully funded.",
        remedy: "Review the payment accounts and available cash in the household forecast.", action: { kind: "funding" } });
      if (!seen.size && lifecycle === "incomplete") add("partial", { group: partial, problem: "Some outputs could not be modeled.", remedy: "Review covered periods before using totals.", action: { kind: "review" } });
    }
  }
  return buckets.flat();
}


/** Allow-list the identity. Never traverse law catalogs, source books or histories. */
export function diagnosticIdentity(d: Diagnostic) {
  return JSON.stringify([d.recordIndex, d.comparisonLeg, d.comparisonRunId, d.scenarioId, d.code, d.category, d.entityType, d.entityId, d.fieldPath, d.jurisdiction, d.taxYear,
    [...new Set(d.relatedIds ?? [])].sort(), d.operation, d.at, d.character, d.sponsorId, d.ruleId, d.ruleKind,
    d.factsYear, d.requirement, d.message, d.severity, d.personId, d.householdId, d.positionId, d.accountId, d.fundingId,
    d.operationId, d.allocationId, d.incomeId, d.method, d.effectiveFrom, d.effectiveUntil, [...new Set(d.affectedOutputs ?? [])].sort()]);
}
