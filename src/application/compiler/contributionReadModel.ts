import type { CompiledCashFlow } from "./cashFlow.js";
import { resolveAnnualFinancialFact } from "../financialFacts.js";
import { reviewPlanning } from "../planningReview.js";
import { planKey } from "../planCompensation.js";
import { money } from "../../values/index.js";
import { contributionYearEvidence, type ContributionOrigin } from "../../simulation/contributionEvidence.js";
import type { PortableModelEnvelope } from "../../model/modelVersion.js";
import type { AuthoritativeState } from "../../state/index.js";
import { workplaceCapacity } from "../../rules/contribution2026.js";
import { Money, USD } from "../../values/index.js";
import { durablePersonalPurchaseInstructions } from "./personalPurchases.js";
import { durablePayrollAllocations } from "./payrollAuthoring.js";
import { objects } from "./shared.js";
import { OpeningUsageFailure, compileOpeningContributionUsage, savedOpeningContributionUsage } from "./contributionOpening.js";
import { historicalContributionScopes } from "./contributionHistoryScopes.js";

export interface ContributionCapacityReadModel {
  readonly failure?: ReturnType<typeof contributionYearEvidence> & { readonly stage: "capacity" | "opening" };
  readonly modeledRoth?: boolean;
  readonly catchupPending?: boolean;
  readonly modeledCompensation?: boolean;
  readonly provenance?: "projected_current_law";
  readonly lawVersion?: string;
  readonly accountId: string; readonly year: number; readonly bucketIdentity: string; readonly categories: readonly string[];
  readonly annualLimit?: string; readonly yearToDate?: string; readonly remaining?: string; readonly diagnostics: readonly string[];
  readonly openingUsage?: string; readonly forecastUsage?: string;
}
/** Capacity uses the same law facts and committed ledger as execution, never the account balance. */
export const contributionCapacityReadModel = (model: PortableModelEnvelope, state?: AuthoritativeState, execution?: CompiledCashFlow["input"]): readonly ContributionCapacityReadModel[] => {
  const effective = new Map(execution?.incomes.flatMap(i => (i.payrollContributions ?? []).map(a => [a.id, a.policy] as const)));
  const review = !execution && !state ? reviewPlanning(model) : undefined;
  const plans = [...historicalContributionScopes(model).map(item => ({ ...item, accountId: "", origin: { positionId: item.investmentId, allocationId: item.id } })), ...durablePersonalPurchaseInstructions(model).flatMap(item => item.contribution === undefined ? [] : [{ accountId: String(item.contribution.limits.find(binding => binding.target.targetType === "account")?.target.targetId ?? ""), investmentId: item.investmentId, origin: { positionId: item.investmentId, fundingId: String(item.sourceCashAccountId) }, policy: item.contribution }]),
    ...durablePayrollAllocations(model).map(item => ({ accountId: String(item.allocation.accountId), investmentId: String(item.allocation.positionId), origin: { positionId: String(item.allocation.positionId), allocationId: item.allocation.id, incomeId: item.incomeId }, policy: effective.get(item.allocation.id) ?? item.allocation.policy }))];
  const rows = new Map<string, ContributionCapacityReadModel>();
  let opening: AuthoritativeState["contributions"];
  let openingDiagnostic: OpeningUsageFailure | undefined;
  try {
    const saved = savedOpeningContributionUsage(model);
    opening = saved === undefined ? undefined : compileOpeningContributionUsage(model, saved.asOf).contributions;
  } catch (error) { openingDiagnostic = error instanceof OpeningUsageFailure ? error : new OpeningUsageFailure("OPENING_USAGE_UNVERIFIED"); }
  for (const plan of plans) {
    const investment = objects(model, "Investment").find(value => value.investment_id === plan.investmentId);
    const accountId = plan.accountId || String(investment?.account_id ?? "");
    const origin: ContributionOrigin = "fundingId" in plan.origin && typeof investment?.contribution_model_id === "string"
      ? { ...plan.origin, allocationId: investment.contribution_model_id } : plan.origin;
    for (const binding of plan.policy.limits.filter(item => item.includedCharacters.includes(plan.policy.character))) {
      const year = plan.policy.facts.taxYear, identity = `${binding.target.targetType}:${binding.target.targetId}:${binding.bucketKey}:${year}`;
      const group = "incomeId" in plan.origin
        ? review?.groups.find(g => g.personId === plan.policy.personId && g.sponsorId === planKey(plan.policy)) : undefined;
      const preview = group && review?.eligible(group, year);
      const roth = group && plan.policy.character === "roth_401k" ? review?.roth(group, year) : undefined;
      const modeledRoth = binding.kind === "401k_elective" && (plan.policy.modeledRoth || roth?.status === "modeled");
      const modeled = binding.kind === "401k_additions" && !!(plan.policy.modeledPlanPay || preview?.policy);
      const facts = { ...plan.policy.facts };
      if (group) {
        if (preview) facts.eligiblePlanCompensation = money(preview.amount);
        else delete facts.eligiblePlanCompensation;
        if (resolveAnnualFinancialFact(model,"priorYearSponsorWages", { personId: group.personId,
            householdId: plan.policy.householdId, taxYear: year, sponsorId: group.sponsorId }).status === "assumed")
          delete facts.priorYearSponsorWages;
        if (plan.policy.character === "roth_401k") {
          if (roth?.value !== undefined) facts.planHasRoth = roth.value;
          else delete facts.planHasRoth;
        }
      }
      const capacity = workplaceCapacity(binding.kind, facts, plan.policy.character, plan.policy.modeledWorkplace || (!!group && plan.policy.character === "roth_401k"));
      const limit = capacity.status === "complete" ? capacity.catchupPending ? capacity.ordinaryCapacity : capacity.capacity : undefined;
      const ledger = Object.values(state?.contributions ?? opening ?? {});
      const sum = (entries: typeof ledger) => entries.flatMap(entry => entry.buckets.filter(bucket => bucket.identity === identity)).reduce((total, bucket) => total.plus(bucket.amount), Money.zero(USD));
      const used = sum(ledger), prior = sum(ledger.filter(entry => entry.source === "opening")), forecast = sum(ledger.filter(entry => entry.source !== "opening"));
      const usageKnown = state !== undefined || opening !== undefined;
      // A shared bucket may be used by more than one holding. Keep the
      // actual participants, including any scopes rejected by opening validation.
      const failure = (stage: "opening" | "capacity") => {
        const scope = contributionYearEvidence(plan.policy, accountId, String(year), origin, binding);
        const previous = rows.get(`${accountId}:${identity}`)?.failure;
        return { ...scope, stage, relatedIds: [...new Set([...scope.relatedIds,
          ...(previous?.relatedIds ?? []), ...(previous?.allocationId ? [previous.allocationId] : []),
          ...(stage === "opening" ? openingDiagnostic?.relatedIds ?? [] : [])])] };
      };
      rows.set(`${accountId}:${identity}`, capacity.status === "incomplete" ? { accountId, year, bucketIdentity: identity, categories: binding.includedCharacters, failure: failure("capacity"), diagnostics: capacity.diagnostics }
        : { accountId, year, bucketIdentity: identity, ...(modeled ? { modeledCompensation: true } : {}), ...(modeledRoth ? { modeledRoth: true } : {}), ...(capacity.catchupPending ? { catchupPending: true } : {}), categories: binding.includedCharacters, annualLimit: limit!.amount.toString(), ...(!usageKnown || openingDiagnostic ? {} : { openingUsage: prior.amount.toString(), forecastUsage: forecast.amount.toString(), yearToDate: used.amount.toString(), remaining: used.compare(limit!) >= 0 ? "0" : limit!.minus(used).amount.toString() }), ...(!usageKnown || openingDiagnostic ? { failure: failure("opening"), diagnostics: [openingDiagnostic?.message.split(":")[0] ?? "OPENING_CONTRIBUTION_USAGE_REQUIRED"] } : { diagnostics: [] }) });
    }
  }
  for (const account of objects(model, "Account")) if (["traditional_ira", "roth_ira", "traditional_401k", "roth_401k", "hsa", "hsa_investment"].includes(String(account.account_type)) && ![...rows.values()].some(row => row.accountId === account.account_id)) {
    const accountId = String(account.account_id);
    rows.set(accountId, { accountId, year: 2026, bucketIdentity: "unconfigured", categories: [], diagnostics: ["Author annual eligibility facts and contribution scope to determine capacity."] });
  }
  // Future rows read the committed authoritative buckets, including their law
  // provenance. They never recalculate capacity with the opening year's facts.
  const projectedEntries = Object.values(state?.contributions ?? {}).filter(entry => entry.source !== "opening");
  const projectedUsage = new Map<string, Money>();
  for (const entry of projectedEntries) for (const bucket of entry.buckets) if (bucket.facts?.provenance === "projected_current_law") projectedUsage.set(bucket.identity, (projectedUsage.get(bucket.identity) ?? Money.zero(USD)).plus(bucket.amount));
  for (const entry of projectedEntries) for (const bucket of entry.buckets) {
    if (bucket.facts?.provenance !== "projected_current_law") continue;
    const year = Number(entry.at.slice(0, 4));
    const used = projectedUsage.get(bucket.identity)!;
    const limit = bucket.facts.catchupPending ? money(String(bucket.facts.ordinaryLimit)) : bucket.annualLimit;
    rows.set(`${entry.accountId}:${bucket.identity}`, { accountId: entry.accountId, year, bucketIdentity: bucket.identity,
      ...(bucket.facts.catchupPending ? { catchupPending: true } : {}),
      ...(String(bucket.facts.annualFactSources).includes("modeled-roth/v1:") ? { modeledRoth: true } : {}),
      ...(String(bucket.facts?.annualFactSources).includes("modeled-pay/v1:") ? { modeledCompensation: true } : {}),
      categories: plans.flatMap(plan => plan.policy.limits).find(binding => `${binding.target.targetType}:${binding.target.targetId}:${binding.bucketKey}:${year}` === bucket.identity)?.includedCharacters ?? [entry.character],
      annualLimit: limit.amount.toString(), openingUsage: "0", forecastUsage: used.amount.toString(), yearToDate: used.amount.toString(), remaining: used.compare(limit) >= 0 ? "0" : limit.minus(used).amount.toString(), diagnostics: [], provenance: "projected_current_law", lawVersion: String(bucket.facts.lawVersion) });
  }
  return Object.freeze([...rows.values()].sort((a, b) => `${a.accountId}:${a.bucketIdentity}`.localeCompare(`${b.accountId}:${b.bucketIdentity}`)));
};
