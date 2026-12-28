import type { PortableModelEnvelope as Model } from "../model/modelVersion.js";
import { domainId } from "../identity/index.js";
import { money, RateBasis, USD } from "../values/index.js";
import { resolveGrowth, validateSalaryActivation } from "./compiler/cashFlow.js";
import { deriveCanonicalRetirementBindings } from "./compiler/retirementAuthoring.js";
import { nextUtcDate, objects, utcDate, type CanonicalObject } from "./compiler/shared.js";
import { durablePayrollAllocations } from "./compiler/payrollAuthoring.js";
import { annualOccurrences, type PayStream } from "./annualPay.js";
import { ambiguousSalary, compensation, modeledRoth, workplaceGroups, type Workplace } from "./planCompensation.js";
import { currentPlan, newPlanning, workplaceChoice, payOverrides, planning, type Planning } from "./scenarioPlanning.js";
import { resolveAnnualFinancialFact } from "./financialFacts.js";
import { deriveD1ContributionCapacity } from "../rules/contribution2026.js";


/** A pay preview needs no settlement bank, tax setup or election. Reuse the
 * compiler's rate, event admission, inclusive final date and occurrence path. */
function preview(model: Model, plan: CanonicalObject, income: CanonicalObject, config?: Planning): PayStream | undefined {
  const id = String(income.income_id), owner = String(income.owner_id), scenario = String(plan.scenario_id);
  const start = utcDate(income.start_date), end = income.end_date == null ? undefined : nextUtcDate(String(income.end_date));
  if (!start || income.end_date != null && (!end || end <= start) || income.gross_or_net !== "gross" ||
    income.frequency !== "monthly" || typeof income.amount !== "string" || money(income.amount).isNegative() ||
    objects(model, "Income").filter(i => i.income_id === id).length !== 1 ||
    objects(model, "Person").filter(person => person.person_id === owner).length !== 1) return;
  const person = objects(model,"Person").find(p => p.person_id === owner);
  if (!objects(model,"Household").some(h => h.household_id === person?.household_id &&
      Array.isArray(h.members) && h.members.includes(owner))) return;
  const selected = { object: plan, id: scenario };
  const growth = resolveGrowth(model, income, "Income", selected);
  if (growth.status !== "compiled") return;
  const retirement = deriveCanonicalRetirementBindings(model, scenario).find(row => row.incomeId === id);
  if (income.related_event_id != null && !retirement) {
    const event = objects(model, "Event").find(e => e.event_id === income.related_event_id);
    if (!event || validateSalaryActivation(model, income, event, selected, [owner]).status !== "compiled") return;
  }
  if (retirement) {
    const events = objects(model,"Event").filter(e => e.event_id === income.related_event_id);
    const event = events[0];
    if (events.length !== 1 || !event || event.probability_model_id != null || event.trigger_condition != null ||
        event.duration_days != null || event.end_date != null || (Array.isArray(event.dependencies) && event.dependencies.length)) return;
  }
  const stop = retirement && utcDate(retirement.baselineDate);
  return { id: domainId("income", id), ownerId: domainId("person", owner), start, ...(stop ? { stop } : {}), ...(end ? { end } : {}),
    baseMonthlyAmount: money(income.amount, USD), growthBaseAt: start, growthRate: growth.value.rate,
    recurrence: { kind: "utc_monthly", anchor: start, invalidDayPolicy: "skip" },
    primitiveIds: { growth: domainId("primitive-instance", growth.value.primitiveId ?? id), recurrence: domainId("primitive-instance", id) },
    ...payOverrides(model, income, config) };
}

export function planningReview(model: Model) {
  const plan = currentPlan(model);
  const config = planning(model);
  const start = utcDate(plan?.start_date), end = utcDate(plan?.end_date);
  const streams: PayStream[] = [];
  const salaries = objects(model, "Income").filter(i => i.income_type === "salary");
  const components = objects(model, "Income").filter(i => ["bonus","commission","overtime"].includes(String(i.income_type)));
  if (plan) for (const income of [...salaries, ...components]) {
    try {
      const stream = preview(model, plan, income, config);
      if (stream) streams.push(stream);
    } catch { /* A stale override or invalid contract cannot supply modeled pay. */ }
  }
  let groups: Workplace[] = [], payrollProblem = false;
  try { groups = workplaceGroups(durablePayrollAllocations(model).map(a => ({ incomeId: a.incomeId, policy: a.allocation.policy }))); }
  catch { payrollProblem = true; }
  const first = Number(start?.slice(0, 4)), last = Number(end?.slice(0, 4)) - (end?.slice(5,10) === "01-01" ? 1 : 0);
  function annual(incomeId: string, year: number) {
    const stream = streams.find(s => s.id === incomeId);
    if (!stream || !plan || !start || !end || year < first || year > last) return;
    const row = annualOccurrences(stream, String(plan.scenario_id), year, start, end);
    const override = config?.overrides.find(o => o.year === year && o.incomeId === incomeId);
    return { status: override ? "user_overridden" as const : "derived" as const, scenarioId: String(plan.scenario_id),
      year, incomeId, personId: String(stream.ownerId), ruleVersion: "D1:P03:P08:monthly/v2",
      amount: row.total.amount.toString(), original: row.original.amount.toString(), count: row.occurrences.length,
      rate: stream.growthRate.value.toString(), periodic: stream.growthRate.convention.basis === RateBasis.Periodic,
      override };
  }
  const settings = config ?? newPlanning();
  function roth(group: Workplace, year: number) {
    const person = objects(model, "Person").find(p => p.person_id === group.personId);
    if (!person || !group.sponsorId.trim() || payrollProblem || !Number.isInteger(year) || year < first || year > last) return;
    const scope = { personId: group.personId, householdId: String(person.household_id), sponsorId: group.sponsorId, taxYear: year };
    const source = resolveAnnualFinancialFact(model, "planHasRoth", scope);
    const choice = workplaceChoice(settings, group, year);
    if (source.status === "true_conflict") return { status: source.status, value: undefined, scope };
    if (typeof source.value === "boolean" && (source.status === "known" || choice.roth !== "verified"))
      return { status: source.status, value: source.value, scope };
    const assumption = !ambiguousSalary(groups, group) && modeledRoth(model, streams, group, year, settings);
    if (assumption) return { status: "modeled" as const, value: assumption.value, scope };
  }
  function eligible(group: Workplace, year: number) {
    const person = objects(model, "Person").find(p => p.person_id === group.personId);
    if (!person || !group.sponsorId.trim() || payrollProblem || !Number.isInteger(year) || year < 2026 || year > 9998) return;
    const scope = { personId: group.personId, householdId: String(person.household_id), sponsorId: group.sponsorId, taxYear: year };
    const source = resolveAnnualFinancialFact(model, "eligiblePlanCompensation", scope);
    if (source.status === "true_conflict") return;
    const ambiguous = ambiguousSalary(groups, group);
    if (source.status === "assumed" && workplaceChoice(settings, group, year).policy === "verified") return;
    const modeled = !ambiguous && source.status === "missing" ? compensation(model, streams, group, year, settings) : undefined;
    const amount = modeled?.amount ?? source.value;
    if (typeof amount !== "string") return;
    const capacity = deriveD1ContributionCapacity("401k_additions", { taxYear: year, eligiblePlanCompensation: money(amount),
      ...(year > 2026 && config?.projectedLaw ? { lawProjection: "projected_current_law" as const } : {}) });
    return { amount, status: modeled ? "modeled" as const : source.status, policy: modeled?.policy,
      capacity: capacity.status === "complete" ? capacity.capacity.amount.toString() : undefined, scope };
  }
  return { config, groups, payrollProblem, salaries, components, first, last, annual, eligible, roth };
}

export function reviewPlanning(model: Model) {
  try { return planningReview(model); } catch { return undefined; }
}
