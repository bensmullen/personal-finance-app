import type { JsonValue, PortableModelEnvelope } from "../../model/modelVersion.js";
import { domainId } from "../../identity/index.js";
import { money, Quantity, SHARE, USD, decimal } from "../../values/index.js";
import type { AuthoritativeState } from "../../state/index.js";
import type { PayrollContributionAllocation } from "../../simulation/payrollContributions.js";
import { canonicalSerialize } from "../../simulation/run.js";
import { authoredContributionRules, compileContributionPolicy, type AuthoredContributionFacts } from "./contributionAuthoring.js";
import { normalizeContributionLimitRuleIds } from "./contributionBindings.js";
import { objects, canonicalId, UUID, EXACT_DECIMAL, utcDate, type CanonicalObject } from "./shared.js";
import type { WorkplaceReclassification } from "../../simulation/workplaceEvents.js";
import { openingUnvestedQuantity } from "./workplaceOpening.js";
import { historicalContributionScopes } from "./contributionHistoryScopes.js";

export const PAYROLL_ADAPTER = "d1-payroll-contribution/v1";
const record = (value: JsonValue | undefined): value is CanonicalObject => typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (message: string): never => { throw new Error(message); };
const rate = (value: JsonValue | undefined, field: "rate" | "cap" | "vested" = "rate"): string => {
  if (typeof value !== "string" || !EXACT_DECIMAL.test(value) || decimal(value).isNegative() || decimal(value).compare(decimal("1")) > 0) {
    if (field === "cap") return fail("PAYROLL_MATCH_CAP_INVALID");
    if (field === "vested") return fail("PAYROLL_VESTED_SHARE_INVALID");
    return fail("PAYROLL_RATE_INVALID");
  }
  return value;
};
const fixed = (value: JsonValue | undefined) => {
  if (typeof value !== "string" || !EXACT_DECIMAL.test(value) || money(value).isNegative() || !money(value).amount.fitsScale(2)) return fail("PAYROLL_FIXED_AMOUNT_INVALID");
  return money(value);
};
export interface DurablePayrollAllocation { readonly incomeId: string; readonly allocation: PayrollContributionAllocation; readonly events: readonly WorkplaceReclassification[] }
export const payrollOpeningUnvestedUnits = (model: PortableModelEnvelope, investmentId: string): string => {
  const investment = objects(model, "Investment").find(item => item.investment_id === investmentId);
  return investment === undefined ? "0" : openingUnvestedQuantity(model, investment).amount.toString();
};
export const supportsD1SpouseHsaScope = (model: PortableModelEnvelope, members: readonly string[]): boolean => {
  if (members.length !== 2) return false;
  const plans = durablePayrollAllocations(model);
  const policies = [...plans.map(item => item.allocation.policy), ...historicalContributionScopes(model).map(item => item.policy)];
  return members.every(member => policies.some(policy => policy.personId === member && policy.character.endsWith("_hsa") && policy.facts.hsaCoverage === "family" && policy.facts.hsaFullYearEligible === true));
};

/** Keep the exact failing adapter scope across compiler catch boundaries. */
export class PayrollPolicyFailure extends Error {
  constructor(message: string, readonly investmentId: string | undefined, readonly relatedIds: readonly string[], readonly requirement = message) { super(message); }
}
export function payrollPolicyDiagnostic(error: unknown, capability: string) {
  const message = error instanceof Error ? error.message : "Unsupported payroll policy";
  return { code: "PAYROLL_CONTRIBUTION_UNSUPPORTED", capability, message, entityType: "Investment",
    operation: "Compile payroll contribution", requirement: error instanceof PayrollPolicyFailure ? error.requirement : message,
    ...(error instanceof PayrollPolicyFailure ? { ...(error.investmentId ? {entityId: error.investmentId} : {}), relatedIds: error.relatedIds } : {}) };
}

/** A linked P03 adapter allocates actual gross payroll occurrences; it creates no independent cash schedule. */
export const durablePayrollAllocations = (model: PortableModelEnvelope): readonly DurablePayrollAllocation[] => {
 const allocations = objects(model, "Investment").flatMap(investment => {
  const primitive = objects(model, "PrimitiveInstance").find(item => item.primitive_instance_id === investment.contribution_model_id);
  if (!primitive || !record(primitive.parameters) || primitive.parameters.adapter !== PAYROLL_ADAPTER) return [];
  let rejectedRequirement: string | undefined;
  try {
    if (primitive.primitive_id !== "P03" || primitive.enabled !== true || primitive.start_date != null || primitive.end_date != null || !record(primitive.input_bindings)) return fail("PAYROLL_PRIMITIVE_UNSUPPORTED");
    const roots = objects(model, "Scenario").filter(item => item.enabled === true && item.base_scenario_id == null);
    if (roots.length !== 1 || primitive.scenario_id !== roots[0]!.scenario_id || investment.scenario_id != null && investment.scenario_id !== primitive.scenario_id) return fail("PAYROLL_ROOT_SCENARIO_REQUIRED");
    if (Object.keys(primitive.parameters).some(key => !["adapter", "priority", "contribution", "calculation", "vestedFraction", "contingentEvents", "openingUnvestedQuantity"].includes(key)) || Object.keys(primitive.input_bindings).some(key => key !== "income_id")) return fail("PAYROLL_POLICY_FIELDS_UNSUPPORTED");
    const incomeId = primitive.input_bindings.income_id;
    const income = objects(model, "Income").find(item => item.income_id === incomeId);
    const account = objects(model, "Account").find(item => item.account_id === investment.account_id);
    if (typeof incomeId !== "string" || !UUID.test(incomeId) || !income || income.income_type !== "salary" ||
        income.gross_or_net === "net" || !account || account.currency !== "USD" || income.owner_id !== account.owner_id ||
        investment.owner_id != null && investment.owner_id !== account.owner_id) {
      rejectedRequirement = typeof incomeId !== "string" || !UUID.test(incomeId) ? "Missing salary identifier" :
        !income ? "The selected salary is missing" :
        income.income_type !== "salary" ? "The selected income is not a salary" :
        income.gross_or_net === "net" ? "The salary records net pay only" :
        !account ? "The destination account is missing" :
        account.currency !== "USD" ? "The destination account is not in US dollars" :
        income.owner_id !== account.owner_id ? "The salary and account owners differ" : "The holding and account owners differ";
      return fail("PAYROLL_GROSS_SALARY_OWNER_REQUIRED");
    }
    const policy = compileContributionPolicy(model, account, primitive.parameters.contribution);
    openingUnvestedQuantity(model, investment);
    const hsa = policy.character.endsWith("_hsa");
    if (hsa ? !["hsa", "hsa_investment"].includes(String(account.account_type)) || account.tax_treatment !== "tax_free" : !["traditional_401k", "roth_401k"].includes(String(account.account_type))) return fail("PAYROLL_DESTINATION_CHARACTER_UNSUPPORTED");
    if (!hsa && (policy.character === "traditional_401k" || policy.character === "after_tax_401k" || policy.character === "employer_401k") && account.account_type !== "traditional_401k" || policy.character === "roth_401k" && account.account_type !== "roth_401k") return fail("PAYROLL_DESTINATION_CHARACTER_MISMATCH");
    if (!hsa && account.tax_treatment !== (account.account_type === "roth_401k" ? "tax_free" : "tax_deferred")) return fail("PAYROLL_DESTINATION_TAX_TREATMENT_MISMATCH");
    const calculation = primitive.parameters.calculation;
    if (!record(calculation)) return fail("PAYROLL_CALCULATION_REQUIRED");
    const parsed: PayrollContributionAllocation["calculation"] = calculation.kind === "fixed" ? { kind: "fixed", amount: fixed(calculation.amount) }
      : calculation.kind === "percent" ? { kind: "percent", rate: rate(calculation.rate) }
        : calculation.kind === "match" ? { kind: "match", rate: rate(calculation.rate), compensationCapRate: rate(calculation.compensationCapRate,"cap") } : fail("PAYROLL_CALCULATION_UNSUPPORTED");
    const priority = primitive.parameters.priority, fraction = rate(primitive.parameters.vestedFraction,"vested");
    if (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < 0) return fail("PAYROLL_PRIORITY_REQUIRED");
    const employer = policy.character.startsWith("employer_");
    if (!employer && fraction !== "1" || policy.character === "employer_hsa" && fraction !== "1" || !employer && parsed.kind === "match") return fail("PAYROLL_VESTING_OR_MATCH_UNSUPPORTED");
    if (investment.investment_type !== "equity" && investment.investment_type !== "fund" || typeof investment.price !== "string" || !EXACT_DECIMAL.test(investment.price) || !money(investment.price).isPositive()) return fail("PAYROLL_EXECUTABLE_POSITION_REQUIRED");
    const eventBindings = primitive.parameters.contingentEvents ?? [];
    if (!Array.isArray(eventBindings) || policy.character !== "employer_401k" && eventBindings.length > 0) return fail("WORKPLACE_EVENT_CHARACTER_UNSUPPORTED");
    const events: WorkplaceReclassification[] = eventBindings.map(binding => {
      if (!record(binding) || typeof binding.eventId !== "string" || binding.kind !== "vest" && binding.kind !== "forfeit") return fail("WORKPLACE_EVENT_BINDING_INVALID");
      const event = objects(model, "Event").find(item => item.event_id === binding.eventId);
      if (!event || event.enabled !== true || event.scenario_id !== primitive.scenario_id || event.trigger_type !== "scheduled" || event.trigger_condition != null || event.probability_model_id != null || event.end_date != null || !Array.isArray(event.effect_ids) || event.effect_ids.length > 0 || !Array.isArray(event.dependencies) || event.dependencies.length > 0 || typeof event.start_date !== "string" || !utcDate(event.start_date)) return fail("WORKPLACE_EVENT_COMPLEXITY_UNSUPPORTED");
      return { eventId: binding.eventId, positionId: domainId("position", String(investment.investment_id)), at: utcDate(event.start_date)!, kind: binding.kind };
    });
    return [{ incomeId, events, allocation: { id: String(primitive.primitive_instance_id), priority, accountId: domainId("account", String(account.account_id)), positionId: domainId("position", String(investment.investment_id)), policy, calculation: parsed, vestedFraction: fraction } }];
  } catch (error) {
    const income = record(primitive.input_bindings) ? primitive.input_bindings.income_id : undefined;
    const account = objects(model, "Account").filter(item => item.account_id === investment.account_id);
    const person = account.length === 1 ? account[0]?.owner_id : undefined;
    const salaries = objects(model,"Income").filter(row => row.income_id === income);
    const salary = salaries.length === 1 ? salaries[0] : undefined;
    const message = error instanceof Error ? error.message : "Unsupported payroll policy";
    throw new PayrollPolicyFailure(message,
      String(investment.investment_id), [primitive.primitive_instance_id, investment.account_id, income, person,
        salary?.owner_id, investment.owner_id, primitive.scenario_id, investment.scenario_id]
        .filter((id): id is string => typeof id === "string" && UUID.test(id)),rejectedRequirement);
  }
});
 const events = allocations.flatMap(item => item.events);
 const conflicts = <T>(items: readonly T[], key: (item:T) => string) => {
   const counts = new Map<string,number>();
   for (const row of items) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
   return items.filter(row => counts.get(key(row))! > 1);
 };
 const reused = conflicts(allocations,row => row.allocation.id);
 if (reused.length) throw new PayrollPolicyFailure("PAYROLL_POLICY_BINDING_AMBIGUOUS",undefined,
   [...new Set(reused.flatMap(({allocation,incomeId}) => [allocation.id,allocation.positionId,allocation.accountId,incomeId,allocation.policy.personId]))]);
 const duplicateEvents = conflicts(events,row => row.eventId);
 const simultaneous = conflicts(events,row => JSON.stringify([row.positionId,row.at]));
 if (duplicateEvents.length || simultaneous.length) throw new PayrollPolicyFailure("WORKPLACE_EVENT_AMBIGUOUS",undefined,
   [...new Set([...duplicateEvents,...simultaneous].flatMap(row => [row.eventId,row.positionId]))]);
 // Collection order is not payroll priority; preserve the explicit authored order.
 return allocations.sort((a, b) => a.allocation.priority - b.allocation.priority || a.allocation.id.localeCompare(b.allocation.id));
};

export const payrollOpeningBalances = (model: PortableModelEnvelope, allocations: readonly DurablePayrollAllocation[]) => {
  const accounts: AuthoritativeState["accounts"] = {}, positions: AuthoritativeState["positions"] = {}, contingentPositions: NonNullable<AuthoritativeState["contingentPositions"]> = {};
  for (const { allocation } of allocations) {
    const account = objects(model, "Account").find(item => item.account_id === allocation.accountId)!;
    const investment = objects(model, "Investment").find(item => item.investment_id === allocation.positionId)!;
    if (typeof account.opening_balance !== "string" || !EXACT_DECIMAL.test(account.opening_balance) || typeof investment.quantity !== "string" || !EXACT_DECIMAL.test(investment.quantity)) return fail("PAYROLL_OPENING_BALANCE_INVALID");
    const price = money(String(investment.price), USD), quantity = Quantity.parse(investment.quantity, SHARE), value = price.times(quantity.amount);
    if (investment.market_value != null && !fixed(investment.market_value).equals(value)) return fail("PAYROLL_MARKET_VALUE_INCONSISTENT");
    accounts[allocation.accountId] = { id: allocation.accountId, ownerId: domainId("person", String(account.owner_id)), kind: allocation.policy.character.endsWith("_hsa") ? "other" : "retirement", cash: money(account.opening_balance, USD) };
    const unvested = openingUnvestedQuantity(model, investment);
    positions[allocation.positionId] = { id: allocation.positionId, accountId: allocation.accountId, quantity: quantity.minus(unvested), price, carryingValue: value.minus(price.times(unvested.amount)) };
    if (!unvested.amount.isZero()) contingentPositions[allocation.positionId] = { positionId: allocation.positionId, quantity: unvested, carryingValue: price.times(unvested.amount) };
  }
  return { accounts, positions, contingentPositions };
};

export interface PayrollContributionPlan {
  readonly primitiveId: string; readonly investmentId: string; readonly incomeId: string; readonly priority: number;
  readonly character: "traditional_401k" | "roth_401k" | "after_tax_401k" | "employee_hsa" | "employer_401k" | "employer_hsa";
  readonly calculation: { readonly kind: "fixed"; readonly amount: string } | { readonly kind: "percent"; readonly rate: string } | { readonly kind: "match"; readonly rate: string; readonly compensationCapRate: string };
  readonly facts: AuthoredContributionFacts; readonly planKey?: string; readonly vestedFraction: string; readonly excessPolicy: "reject" | "auto_cap";
  readonly contingentEvents?: readonly { readonly eventId: string; readonly kind: "vest" | "forfeit"; readonly date: string }[];
  readonly openingUnvestedQuantity?: string;
}
export const authorPayrollContributionPlan = (model: PortableModelEnvelope, plan: PayrollContributionPlan): PortableModelEnvelope => {
  if (!UUID.test(plan.primitiveId)) return fail("PAYROLL_POLICY_ID_INVALID");
  const investment = objects(model, "Investment").find(item => canonicalId(item, "investment_id") === plan.investmentId.toLowerCase());
  const account = objects(model, "Account").find(item => item.account_id === investment?.account_id);
  const person = objects(model, "Person").find(item => item.person_id === account?.owner_id);
  if (!investment || !account || !person) return fail("PAYROLL_DESTINATION_REQUIRED");
  if (investment.contribution_model_id != null && investment.contribution_model_id !== plan.primitiveId.toLowerCase()) return fail("PAYROLL_EXISTING_POLICY_REQUIRES_SAME_ID");
  const prior = objects(model, "PrimitiveInstance").find(item => item.primitive_instance_id === plan.primitiveId.toLowerCase());
  if (prior && (!record(prior.parameters) || prior.parameters.adapter !== PAYROLL_ADAPTER || investment.contribution_model_id !== prior.primitive_instance_id)) return fail("PAYROLL_POLICY_ID_COLLISION");
  const hsa = plan.character.endsWith("_hsa");
  const rules = authoredContributionRules(String(person.person_id), hsa ? ["hsa_individual", ...(plan.facts.hsaCoverage === "family" ? ["hsa_family" as const] : [])] : ["401k_additions", ...(["traditional_401k", "roth_401k"].includes(plan.character) ? ["401k_elective" as const] : [])], plan.facts.taxYear, { ...(plan.planKey === undefined ? {} : { planKey: plan.planKey }), householdId: String(person.household_id) });
  for (const rule of rules) {
    const existing = objects(model, "TaxRule").find(item => item.tax_rule_id === rule.tax_rule_id);
    if (existing && canonicalSerialize(existing) !== canonicalSerialize(rule)) return fail("CONTRIBUTION_RULE_ID_COLLISION");
  }
  const facts: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(plan.facts)) if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") facts[key] = value;
  const root = objects(model, "Scenario").filter(item => item.enabled === true && item.base_scenario_id == null);
  if (root.length !== 1) return fail("PAYROLL_ROOT_SCENARIO_REQUIRED");
  const events = plan.contingentEvents === undefined ? [] : plan.contingentEvents.map(item => {
    if (!UUID.test(item.eventId) || !utcDate(item.date)) return fail("WORKPLACE_EVENT_INVALID");
    const existing = objects(model, "Event").find(event => event.event_id === item.eventId);
    if (existing && !(record(prior?.parameters) && Array.isArray(prior.parameters.contingentEvents) && prior.parameters.contingentEvents.some(binding => record(binding) && binding.eventId === item.eventId))) return fail("WORKPLACE_EVENT_ID_COLLISION");
    return { event_id: item.eventId, name: item.kind === "vest" ? "Workplace full vesting" : "Workplace contingent forfeiture", event_type: "other", start_date: item.date, trigger_type: "scheduled", effect_ids: [], dependencies: [], precedence: 0, enabled: true, scenario_id: String(root[0]!.scenario_id) };
  });
  const openingUnvested = plan.openingUnvestedQuantity ?? (record(prior?.parameters) ? prior.parameters.openingUnvestedQuantity : undefined);
  const primitive: CanonicalObject = { primitive_instance_id: plan.primitiveId.toLowerCase(), primitive_id: "P03", enabled: true, scenario_id: String(root[0]!.scenario_id), input_bindings: { income_id: plan.incomeId },
    parameters: { adapter: PAYROLL_ADAPTER, priority: plan.priority, calculation: { ...plan.calculation }, vestedFraction: plan.vestedFraction, ...(openingUnvested === undefined ? {} : { openingUnvestedQuantity: openingUnvested }), ...(plan.contingentEvents === undefined && record(prior?.parameters) && prior.parameters.contingentEvents !== undefined ? { contingentEvents: prior.parameters.contingentEvents } : { contingentEvents: events.map(item => ({ eventId: item.event_id, kind: plan.contingentEvents!.find(binding => binding.eventId === item.event_id)!.kind })) }), contribution: { character: plan.character, personId: String(person.person_id), householdId: String(person.household_id), facts, excessPolicy: plan.excessPolicy } } };
  const next = { ...model, objects: { ...model.objects,
    Investment: objects(model, "Investment").map(item => item === investment ? { ...item, contribution_model_id: plan.primitiveId.toLowerCase() } : item),
    Account: objects(model, "Account").map(item => item === account ? { ...item, contribution_limit_rule_id: null, contribution_limit_rule_ids: [...new Set([...normalizeContributionLimitRuleIds(item), ...rules.map(rule => String(rule.tax_rule_id))])].sort() } : item),
    TaxRule: [...objects(model, "TaxRule").filter(item => !rules.some(rule => rule.tax_rule_id === item.tax_rule_id)), ...rules],
    PrimitiveInstance: [...objects(model, "PrimitiveInstance").filter(item => item.primitive_instance_id !== plan.primitiveId.toLowerCase()), primitive],
    Event: [...objects(model, "Event").filter(item => !events.some(event => event.event_id === item.event_id)), ...events],
  } };
  durablePayrollAllocations(next);
  return next;
};
