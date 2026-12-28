import type { PortableModelEnvelope as Model } from "../model/modelVersion.js";
import type { ContributionPolicy } from "../simulation/contributions.js";
import type { CompiledCashFlow } from "./compiler/cashFlow.js";
import { Money, USD, money } from "../values/index.js";
import { objects, utcDate } from "./compiler/shared.js";
import { annualOccurrences, compiledPayStreams, type PayStream } from "./annualPay.js";
import { currentPlan, newPlanning, planning, sameSalaries, workplaceChoice, type Planning } from "./scenarioPlanning.js";
import { resolveAnnualFinancialFact } from "./financialFacts.js";
import { workplaceCapacity } from "../rules/contribution2026.js";

export type Workplace = { personId: string; sponsorId: string; salaryIds: readonly string[] };
export const planKey = (policy: ContributionPolicy) =>
  policy.limits.find(binding => binding.kind === "401k_additions")?.bucketKey.slice("401k_additions:".length);

/** The election identifies the employer/plan. Display labels never establish a link. */
export function workplaceGroups(links: readonly { incomeId: string; policy: ContributionPolicy }[]) {
  const groups: Workplace[] = [];
  for (const { incomeId, policy } of links) {
    const sponsorId = planKey(policy);
    if (!sponsorId) continue;
    const match = groups.find(group => group.personId === policy.personId && group.sponsorId === sponsorId);
    if (!match) groups.push({ personId: policy.personId, sponsorId, salaryIds: [incomeId] });
    else match.salaryIds = [...new Set([...match.salaryIds, incomeId])].sort();
  }
  // A salary assigned to different sponsors has no unambiguous modeled scope.
  return groups;
}
export function ambiguousSalary(groups: readonly Workplace[], group: Workplace) {
  return groups.some(other => other.sponsorId !== group.sponsorId && other.personId === group.personId &&
    other.salaryIds.some(id => group.salaryIds.includes(id)));
}

export function compensation(model: Model, streams: readonly PayStream[], group: Workplace, year: number, config: Planning) {
  const plan = objects(model, "Scenario").find(p => p.enabled === true && p.base_scenario_id == null);
  const start = utcDate(plan?.start_date), end = utcDate(plan?.end_date);
  if (!start || !end || start.slice(0, 4) > String(year) || end.slice(0, 10) <= year + "-01-01") return;
  const { pay: choice, policy } = workplaceChoice(config, group, year);
  if (policy === "verified" || !group.salaryIds.length || choice && !sameSalaries(choice, group)) return;
  const extras = choice?.componentIds ?? [];
  if (policy !== "base" && !extras.length || policy === "base" && extras.length) return;
  const included = policy === "custom" ? [...extras] : [...group.salaryIds, ...extras];
  if (new Set(included).size !== included.length || !validSalary(model, streams, group)) return;
  let total = Money.zero(USD);
  for (const id of included) {
    const sources = objects(model, "Income").filter(i => i.income_id === id);
    const source = sources[0];
    const matches = streams.filter(i => i.id === id && i.ownerId === group.personId);
    const stream = matches[0];
    if (!source || sources.length !== 1 || source.owner_id !== group.personId || source.gross_or_net !== "gross" ||
        source.frequency !== "monthly" || !stream || matches.length !== 1 || !stream.baseMonthlyAmount.currency.equals(USD)) return;
    if (group.salaryIds.includes(id) ? source.income_type !== "salary" :
        !(policy === "bonus" ? ["bonus"] : ["bonus", "commission", "overtime"]).includes(String(source.income_type))) return;
    total = total.plus(annualOccurrences(stream, String(plan?.scenario_id), year, start, end).total);
  }
  return { amount: total.amount.toString(), policy, included };
}

function validSalary(model: Model, streams: readonly PayStream[], group: Workplace) {
  return group.salaryIds.length > 0 && new Set(group.salaryIds).size === group.salaryIds.length && group.salaryIds.every(id => {
    const sources = objects(model, "Income").filter(i => i.income_id === id);
    const source = sources[0];
    const matches = streams.filter(s => s.id === id);
    return sources.length === 1 && source?.owner_id === group.personId && source?.income_type === "salary" &&
      source.gross_or_net === "gross" && source.frequency === "monthly" && matches.length === 1 &&
      matches[0]?.ownerId === group.personId && matches[0].baseMonthlyAmount.currency.equals(USD);
  });
}

export function modeledRoth(model: Model, streams: readonly PayStream[], group: Workplace, year: number, config: Planning) {
  const plan = currentPlan(model);
  const start = utcDate(plan?.start_date), end = utcDate(plan?.end_date);
  const { feature, roth } = workplaceChoice(config, group, year);
  if (!plan || !start || !end || roth === "verified" || feature && !sameSalaries(feature, group) ||
      !validSalary(model, streams, group) || !streams.some(s => group.salaryIds.includes(s.id) &&
        annualOccurrences(s, String(plan.scenario_id), year, start, end).occurrences.length)) return;
  return { value: roth === "yes", from: feature?.firstYear ?? Number(start.slice(0,4)), scenarioId: String(plan.scenario_id) };
}

/** Enrich only the modeled salary copy. No changes to annual evidence,
 * historical usage, provider wages, or the user's saved election. */
export function modeledPlanPolicies(model: Model, input: CompiledCashFlow["input"], effectiveScenario?: string) {
  const config = planning(model) ?? newPlanning();
  const groups = workplaceGroups(input.incomes.flatMap(i => (i.payrollContributions ?? []).map(a => ({ incomeId: i.id, policy: a.policy }))));
  const streams = compiledPayStreams(input);
  const cache = new Map<string, ReturnType<typeof compensation>>();
  return (policy: ContributionPolicy): ContributionPolicy => {
    const sponsorId = planKey(policy);
    const group = groups.find(g => g.sponsorId === sponsorId && g.personId === policy.personId);
    if (!group || !policy.character.endsWith("_401k")) return policy;
    const ambiguous = ambiguousSalary(groups, group);
    const derive = (year: number) => {
      if (ambiguous) return;
      const key = JSON.stringify([policy.personId, sponsorId, year]);
      if (!cache.has(key)) cache.set(key, compensation(model, streams, group, year, config));
      return cache.get(key);
    };
    const feature = (year: number) => {
      if (ambiguous || policy.character !== "roth_401k") return;
      const assumption = modeledRoth(model, streams, group, year, config);
      return assumption && { ...assumption, scenarioId: effectiveScenario ?? assumption.scenarioId };
    };
    const facts = { ...policy.facts };
    const scope = { personId: group.personId, householdId: policy.householdId, sponsorId: group.sponsorId, taxYear: facts.taxYear };
    const choice = workplaceChoice(config, group, facts.taxYear);
    const assumed = (field: "eligiblePlanCompensation" | "planHasRoth" | "priorYearSponsorWages") =>
      resolveAnnualFinancialFact(model, field, scope).status === "assumed";
    if (choice.policy === "verified" && assumed("eligiblePlanCompensation")) delete facts.eligiblePlanCompensation;
    if (choice.roth === "verified" && assumed("planHasRoth")) delete facts.planHasRoth;
    if (assumed("priorYearSponsorWages")) delete facts.priorYearSponsorWages;
    const base = facts.eligiblePlanCompensation === undefined ? derive(facts.taxYear) : undefined;
    const roth = facts.planHasRoth === undefined ? feature(facts.taxYear) : undefined;
    if (base) facts.eligiblePlanCompensation = money(base.amount, USD);
    if (roth) facts.planHasRoth = roth.value;
    const annualFacts = policy.annualFacts?.map(row => {
      if (row.status === "true_conflict" || row.sponsorId !== sponsorId) return row;
      const facts = { ...row.facts };
      const choice = workplaceChoice(config, group, row.year);
      const sources = [...row.sources];
      const assumed = (field: string) => sources.some(s => s.field === field) &&
        sources.every(s => s.field !== field || s.provenance === "assumption");
      const elective = row.bucketKey === "401k_elective";
      if (elective) {
        if (assumed("priorYearSponsorWages")) delete facts.priorYearSponsorWages;
        if (choice.roth === "verified" && assumed("planHasRoth")) delete facts.planHasRoth;
        const roth = facts.planHasRoth === undefined ? feature(row.year) : undefined;
        if (roth) {
          facts.planHasRoth = roth.value;
          sources.push({ field: "planHasRoth", id: roth.scenarioId, ruleVersion: "modeled-roth/v1:" + roth.from, provenance: "assumption" });
        }
      } else if (row.bucketKey === "401k_additions:" + sponsorId) {
        if (choice.policy === "verified" && assumed("eligiblePlanCompensation")) delete facts.eligiblePlanCompensation;
        const pay = facts.eligiblePlanCompensation === undefined ? derive(row.year) : undefined;
        if (pay) {
          facts.eligiblePlanCompensation = money(pay.amount, USD);
          for (const id of pay.included) sources.push({ id, field: "eligiblePlanCompensation", ruleVersion: "modeled-pay/v1:" + pay.policy, provenance: "assumption" });
        }
      } else return row;
      const capacity = workplaceCapacity(elective ? "401k_elective" : "401k_additions", facts, policy.character, policy.character === "roth_401k");
      return { ...row, facts, sources, ...(capacity.status === "incomplete"
        ? { status: "missing" as const, problems: capacity.diagnostics }
        : { status: sources.length > row.sources.length ? "modeled" as const : row.status, problems: [] }) };
    });
    return { ...policy, facts, ...(policy.character === "roth_401k" ? { modeledWorkplace: true as const } : {}), ...(annualFacts ? { annualFacts } : {}),
      ...(roth ? { modeledRoth: roth } : {}),
      ...(base ? { modeledPlanPay: { policy: base.policy, incomeIds: base.included } } : {}) };
  };
}
