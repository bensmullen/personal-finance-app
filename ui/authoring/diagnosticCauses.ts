import type { DisplayDiagnostic } from "../entityPresentation.js";

/** Each entry corresponds to an explicit tax participant capability boundary. */
export const taxCauses: Readonly<Record<string,string>> = {
  annual_rule_transition: "The year spans tax rules without a supported transition.",
  canonical_rule_reference: "A saved tax rule has no verified catalog binding.",
  contribution_jurisdiction_base: "Taxable pay after contributions is unverified.",
  currency: "The selected tax rules require USD.",
  early_distribution_additional_tax: "Early withdrawal tax is unverified.",
  earned_service_interval: "Work locations changed within a month without a pay allocation.",
  education_additional_tax: "Additional tax on education earnings is unverified.",
  education_roth_state_local: "State or local tax on a 529 transfer to a Roth IRA is unverified.",
  education_state_local_character: "State or local treatment of 529 earnings or recapture is unverified.",
  federal_filer_scope: "Federal household filing eligibility is unknown.",
  fixed_income_federal_character: "Federal treatment of Treasury income is unverified.",
  fixed_income_residence_mismatch: "Residence and issuer tax records disagree.",
  fixed_income_signed_interest: "The tax treatment of excess inflation-linked losses is unverified.",
  fixed_income_source: "The interest record lacks qualified issuer evidence.",
  fixed_income_source_coverage: "Issuer records do not establish full fixed-income coverage.",
  fixed_income_state_local_character: "State or local treatment of interest is unverified.",
  fixed_income_tax_bucket: "The tax category for this interest is unknown.",
  fixed_income_tax_character: "The issuer’s tax classification is incomplete.",
  income_character: "The income type has no supported tax treatment.",
  indirect_rollover_pending: "The indirect rollover is still pending.",
  ira_conversion_annual_closeout: "Annual IRA basis reconciliation is missing.",
  ira_deduction_eligibility: "IRA deduction eligibility lacks income or workplace coverage facts.",
  ira_post_closeout_additional_tax: "Additional IRA tax after year-end reconciliation is unverified.",
  legal_base_or_component: "The applicable tax base or component is unverified.",
  local_residence_jurisdiction: "Local tax applicability at home is unknown.",
  local_work_jurisdiction: "Local tax applicability at work is unknown.",
  medicare_bank_tax_characterization: "The Medicare payment’s tax treatment is unverified.",
  modeled_distribution_character: "Tax treatment of the modeled distribution is unverified.",
  municipality_psd: "Local taxes need the municipality and political subdivision codes.",
  nonresident_state_source: "The catalog does not cover cross-state wage sourcing.",
  opening_tax_year: "The midyear opening lacks earlier income and payment credits.",
  pension_source_coverage: "The pension record lacks complete provider coverage.",
  pension_tax_characterization: "Taxable pension income is unverified.",
  retirement_distribution_character: "Distribution tax needs annual basis and effective law.",
  retirement_distribution_penalty: "Early distribution tax needs applicable law and eligibility.",
  rollover_deadline: "Rollover timing is unresolved.",
  rule_selection: "The applicable tax rule could not be established.",
  ssa_provisional_income: "Social Security tax needs annual provisional income.",
  ssa_source_coverage: "Social Security payment coverage is unverified.",
  term_life_state_exclusion: "The state tax exclusion for life insurance is unverified.",
  withholding_jurisdiction: "Withheld tax has no corresponding jurisdiction liability.",
  workplace_contribution_legal_base: "Workplace contributions lack an applicable wage-base rule.",
};

const taxRequirements: Record<string,string> = {
  RULE_NOT_ACTIVE: "No active rule matches the filing and jurisdiction facts.",
  RULE_AMBIGUOUS: "Multiple tax rules apply to the same period.",
  RULE_REFERENCE_NOT_FOUND: "The referenced tax rule is absent from the catalog.",
  RULE_TARGET_MISMATCH: "The rule does not cover the selected tax target.",
  RULE_DEFINITION_INVALID: "The catalog cannot establish a valid tax rule binding.",
  taxableBaseEquality: "The jurisdiction has no verified link between gross income and the legal taxable base.",
  adjustedGrossIncomeEquality: "The jurisdiction has no verified adjusted gross income basis.",
};
export function taxProblem(d: DisplayDiagnostic) {
  const category = d.category ?? "";
  if (d.entityType !== "tax_capability" || !Object.hasOwn(taxCauses,category)) return;
  const jurisdiction = d.jurisdiction === "US:NY" || d.jurisdiction === "US-NY" ? "New York" : d.jurisdiction === "US:FEDERAL" ? "Federal" : d.jurisdiction?.replace(/^US:/,"").replaceAll(":"," ");
  const key = [d.fieldPath,d.requirement].find(value => value && Object.hasOwn(taxRequirements,value));
  const cause = key ? taxRequirements[key] :
    d.requirement && /^[a-zA-Z][a-zA-Z ,.-]{5,140}$/.test(d.requirement) ? d.requirement : taxCauses[category];
  return [jurisdiction,d.taxYear,d.operationId && d.operation,d.at?.slice(0,10),cause].filter(Boolean).join(" · ");
}

export const payrollCauses: Readonly<Record<string,string>> = {
  CONTRIBUTION_RULE_ID_COLLISION: "The plan limit identifier already belongs to a different rule.",
  PAYROLL_DESTINATION_REQUIRED: "The holding, account or owner is missing from the contribution destination.",
  PAYROLL_EXISTING_POLICY_REQUIRES_SAME_ID: "This holding already has a different contribution policy.",
  PAYROLL_MARKET_VALUE_INCONSISTENT: "The holding’s recorded market value differs from units times price.",
  PAYROLL_OPENING_BALANCE_INVALID: "The payroll account balance or holding quantity is not an exact decimal.",
  PAYROLL_POLICY_ID_COLLISION: "This contribution identifier already belongs to another policy.",
  PAYROLL_POLICY_ID_INVALID: "The contribution policy identifier is invalid.",
  WORKPLACE_EVENT_ID_COLLISION: "This event identifier already belongs to another activity.",
  WORKPLACE_EVENT_INVALID: "The workplace event needs a valid identity and date.",
  PAYROLL_GROSS_SALARY_OWNER_REQUIRED: "The saved salary, owner and USD account do not form a valid payroll route.",
  PAYROLL_PRIMITIVE_UNSUPPORTED: "The saved payroll schedule is disabled or uses unsupported dates or bindings.",
  PAYROLL_ROOT_SCENARIO_REQUIRED: "Payroll requires a single active base scenario matching the holding.",
  PAYROLL_POLICY_FIELDS_UNSUPPORTED: "The saved payroll policy has unsupported terms.",
  PAYROLL_DESTINATION_CHARACTER_UNSUPPORTED: "The destination does not support this payroll contribution type.",
  PAYROLL_DESTINATION_CHARACTER_MISMATCH: "The contribution type conflicts with the destination account.",
  PAYROLL_DESTINATION_TAX_TREATMENT_MISMATCH: "The workplace account has the wrong tax classification.",
  PAYROLL_CALCULATION_REQUIRED: "The payroll calculation method is missing.",
  PAYROLL_CALCULATION_UNSUPPORTED: "The payroll method is unsupported.",
  PAYROLL_PRIORITY_REQUIRED: "The payroll order must be a nonnegative whole number.",
  PAYROLL_VESTING_OR_MATCH_UNSUPPORTED: "The ownership share or match is invalid for this contribution type.",
  PAYROLL_EXECUTABLE_POSITION_REQUIRED: "Payroll requires a fund or equity with a positive price.",
  PAYROLL_POLICY_BINDING_AMBIGUOUS: "More than one holding uses the same payroll policy.",
  PAYROLL_RATE_INVALID: "The saved payroll rate is outside 0–100% or malformed.",
  PAYROLL_FIXED_AMOUNT_INVALID: "The fixed payroll amount must use nonnegative USD cents.",
  CONTRIBUTION_RULE_YEAR_MISMATCH: "The saved contribution rule and eligibility year disagree.",
  ANNUAL_ADDITIONS_ACCOUNT_PLAN_AMBIGUOUS: "The account needs exactly one annual additions plan.",
  WORKPLACE_EVENT_AMBIGUOUS: "Workplace events repeat an identity or collide on the same holding and date.",
  WORKPLACE_EVENT_CHARACTER_UNSUPPORTED: "This contribution type cannot have vesting events.",
  WORKPLACE_EVENT_COMPLEXITY_UNSUPPORTED: "The saved workplace event is not a supported scheduled event.",
  WORKPLACE_EVENT_BINDING_INVALID: "The workplace event needs a valid vesting or forfeiture link.",
};
