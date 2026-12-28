import type { PortableModelEnvelope as Model } from "../model/modelVersion.js";
import type { ContributionPolicy } from "../simulation/contributions.js";
import type { CompiledCashFlow } from "./compiler/cashFlow.js";
import { Money, USD, money } from "../values/index.js";
import { objects, utcDate } from "./compiler/shared.js";
import { annualOccurrences, compiledPayStreams, type PayStream } from "./annualPay.js";
import { planning, type Planning } from "./scenarioPlanning.js";
import { deriveD1ContributionCapacity } from "../rules/contribution2026.js";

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
  const choice = config.plans.find(p => p.personId === group.personId && p.sponsorId === group.sponsorId &&
    p.firstYear <= year && year <= p.lastYear);
  const policy = choice?.policy ?? config.defaultPay;
  if (policy === "verified" || !group.salaryIds.length || choice &&
    JSON.stringify([...choice.salaryIds].sort()) !== JSON.stringify([...group.salaryIds].sort())) return;
  const extras = choice?.componentIds ?? [];
  if (policy !== "base" && !extras.length || policy === "base" && extras.length) return;
  const included = policy === "custom" ? [...extras] : [...group.salaryIds, ...extras];
  if (new Set(included).size !== included.length || !group.salaryIds.every(id => streams.some(s => s.id === id && s.ownerId === group.personId))) return;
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

/** Enrich ONLY the forecast copy after resolving scenario growth and events.
 * Legacy and historical policies, YTD usage and authorized source books stay untouched. */
export function modeledPlanPolicies(model: Model, input: CompiledCashFlow["input"]) {
  const config = planning(model);
  if (!config) return (policy: ContributionPolicy) => policy;
  const groups = workplaceGroups(input.incomes.flatMap(i => (i.payrollContributions ?? []).map(a => ({ incomeId: i.id, policy: a.policy }))));
  const streams = compiledPayStreams(input);
  const cache = new Map<string, ReturnType<typeof compensation>>();
  return (policy: ContributionPolicy): ContributionPolicy => {
    const sponsorId = planKey(policy);
    const group = groups.find(g => g.sponsorId === sponsorId && g.personId === policy.personId);
    if (!group || !policy.character.endsWith("_401k") || ambiguousSalary(groups, group)) return policy;
    const derive = (year: number) => {
      const key = JSON.stringify([policy.personId, sponsorId, year]);
      if (!cache.has(key)) cache.set(key, compensation(model, streams, group, year, config));
      return cache.get(key);
    };
    const base = policy.facts.eligiblePlanCompensation === undefined ? derive(policy.facts.taxYear) : undefined;
    const annualFacts = policy.annualFacts?.map(row => {
      if (row.status !== "missing" || row.bucketKey !== "401k_additions:" + sponsorId || row.sponsorId !== sponsorId ||
          row.facts.eligiblePlanCompensation !== undefined) return row;
      const pay = derive(row.year);
      if (!pay) return row;
      const facts = { ...row.facts, eligiblePlanCompensation: money(pay.amount, USD) };
      if (deriveD1ContributionCapacity("401k_additions", facts).status !== "complete") return row;
      return { ...row, status: "modeled" as const, facts, problems: [], sources: [...row.sources, ...pay.included.map(id => ({
        id, field: "eligiblePlanCompensation", ruleVersion: "modeled-pay/v1:" + pay.policy, provenance: "assumption" as const,
      }))] };
    });
    return { ...policy, ...(annualFacts ? { annualFacts } : {}), ...(base ? {
      facts: { ...policy.facts, eligiblePlanCompensation: money(base.amount, USD) },
      modeledPlanPay: { policy: base.policy, incomeIds: base.included },
    } : {}) };
  };
}
