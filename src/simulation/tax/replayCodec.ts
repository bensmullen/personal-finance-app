import { registerHouseholdParticipantCodec } from "../r3/participantCodec.js";
import { createTaxCatalog, taxCatalogFingerprint } from "../../rules/tax/catalog.js";
import { Money } from "../../values/index.js";
import type { HouseholdTaxInput } from "./contracts.js";
import { createHouseholdTaxParticipant } from "./participant.js";

const record = (value: unknown): value is Readonly<Record<string, unknown>> => value !== null && typeof value === "object" && !Array.isArray(value);
const interval = (value: unknown): boolean => record(value) && typeof value.effective_date === "string" && (value.expiration_date === undefined || typeof value.expiration_date === "string");
const eligibility = (value: unknown): boolean => Array.isArray(value) && value.every(item => interval(item) && record(item) && typeof item.key === "string" && typeof item.value === "boolean");
const location = (value: unknown): boolean => interval(value) && record(value) && typeof value.state_jurisdiction === "string" && ["local_jurisdiction", "municipality", "psd_code"].every(key => value[key] === undefined || typeof value[key] === "string");
/** Check transport structure; catalog construction subsequently validates every law definition. */
function taxInputs(value: unknown): value is HouseholdTaxInput & { readonly catalogFingerprint: string } {
  return record(value) && typeof value.ownerId === "string" && typeof value.catalogFingerprint === "string" &&
    (value.filingStatus === undefined || typeof value.filingStatus === "string") &&
    Array.isArray(value.catalog) && value.catalog.every(rule => record(rule) && rule.kind === "tax_core") &&
    Array.isArray(value.incomes) && value.incomes.every(income => record(income) &&
      ["id", "ownerId", "incomeType", "taxCharacter", "start"].every(key => typeof income[key] === "string") &&
      Array.isArray(income.residence) && income.residence.every(location) && Array.isArray(income.work) && income.work.every(work => location(work) && record(work) && typeof work.allocation === "string") && eligibility(income.eligibility)) &&
    (value.benefitPeople === undefined || Array.isArray(value.benefitPeople) && value.benefitPeople.every(person => record(person) &&
      typeof person.personId === "string" && Array.isArray(person.residence) && person.residence.every(location) && eligibility(person.eligibility))) &&
    eligibility(value.eligibility) && Array.isArray(value.payments) && value.payments.every(payment => record(payment) && typeof payment.id === "string" && typeof payment.jurisdiction === "string" && typeof payment.at === "string" && payment.amount instanceof Money && ["withholding", "estimated"].includes(String(payment.kind))) &&
    (value.settlements === undefined || Array.isArray(value.settlements) && value.settlements.every(item => record(item) && ["id", "jurisdiction", "at", "taxYear"].every(key => typeof item[key] === "string"))) &&
    Array.isArray(value.diagnostics) && value.diagnostics.every(item => record(item) && item.entityType === "tax_capability" && Array.isArray(item.affectedOutputs)) &&
    (value.payrollWithholding === undefined || Array.isArray(value.payrollWithholding) && value.payrollWithholding.every(item => record(item) && item.version === "payroll-withholding/v1" && item.userConfirmed === true &&
      ["id", "incomeId", "ownerId", "employerId", "depositAccountId", "jurisdiction", "start", "provenance"].every(key => typeof item[key] === "string") &&
      (item.end === undefined || typeof item.end === "string") && record(item.calculation) && (item.calculation.kind === "fixed" ? item.calculation.amount instanceof Money : item.calculation.kind === "percent_gross" && typeof item.calculation.rate === "string"))) &&
    (value.fundingPolicy === undefined || record(value.fundingPolicy) && typeof value.fundingPolicy.id === "string" && Array.isArray(value.fundingPolicy.orderedSources)) &&
    (value.refundAccountId === undefined || typeof value.refundAccountId === "string");
}
const statuses = ["single", "married_joint", "married_separate", "head_of_household", "qualifying_surviving_spouse"];
const annualStatuses = (value: unknown, ownerId: string): boolean => record(value) && Object.entries(value).every(([year, fact]) =>
  /^[0-9]{4}$/.test(year) && record(fact) && fact.taxYear === year && fact.householdId === ownerId &&
  ["known", "missing", "true_conflict"].includes(String(fact.status)) &&
  (fact.status === "known" ? statuses.includes(String(fact.value)) : fact.value === undefined) &&
  (fact.repairPersonId === undefined || typeof fact.repairPersonId === "string") &&
  Array.isArray(fact.sources) && fact.sources.every(source => record(source) && ["id", "label", "value", "provenance", "ruleVersion"].every(key => typeof source[key] === "string")));
function restore(value: unknown, version: 1 | 2 | 3) {
  if (!taxInputs(value)) throw new Error("HOUSEHOLD_TAX_REPLAY_INVALID: portable facts are malformed");
  if (version === 1 ? value.filingStatuses !== undefined : !annualStatuses(value.filingStatuses, String(value.ownerId)) || value.filingStatus !== undefined) throw new Error("HOUSEHOLD_TAX_REPLAY_INVALID: filing contract does not match codec version");
  if ((version === 3) !== (value.benefitPeople !== undefined)) throw new Error("HOUSEHOLD_TAX_REPLAY_INVALID: retirement benefit facts differ from codec version");
  const catalog = createTaxCatalog(value.catalog);
  if (taxCatalogFingerprint(catalog) !== value.catalogFingerprint) throw new Error("HOUSEHOLD_TAX_REPLAY_INVALID: catalog identity changed");
  const { catalogFingerprint: _fingerprint, ...input } = value;
  return createHouseholdTaxParticipant(input);
}
// V1 deliberately retains the original fixed-status arithmetic and fingerprint.
registerHouseholdParticipantCodec({ codec: "household-tax/v1", restore: value => restore(value, 1) });
registerHouseholdParticipantCodec({ codec: "household-tax/v2", restore: value => restore(value, 2) });
registerHouseholdParticipantCodec({ codec: "household-tax/v3", restore: value => restore(value, 3) });
