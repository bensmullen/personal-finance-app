import type { ContributionPolicy, ContributionLimitBinding } from "./contributions.js";
import type { Instant } from "../time/index.js";

export interface ContributionOrigin {
  readonly positionId: string;
  readonly operationId?: string;
  readonly allocationId?: string;
  readonly incomeId?: string;
  readonly fundingId?: string;
  readonly method?: string;
}

/** Only identities from the operation actually being evaluated. No books,
 * monetary payloads, or reconstructed links from generated occurrence IDs. */
export function contributionEvidence(policy: ContributionPolicy, accountId: string, at: Instant,
  origin?: ContributionOrigin, binding?: ContributionLimitBinding) {
  return contributionYearEvidence(policy, accountId, at.slice(0, 4), origin, binding);
}

/** Capacity review has a rule year but no transaction instant. */
export function contributionYearEvidence(policy: ContributionPolicy, accountId: string, taxYear: string,
  origin?: ContributionOrigin, binding?: ContributionLimitBinding) {
  const limits = policy.limits.filter(limit => limit.includedCharacters.includes(policy.character));
  const plans = limits.filter(limit => limit.kind === "401k_additions" && limit.bucketKey.startsWith("401k_additions:"));
  const relatedIds = [accountId, policy.personId, policy.householdId, origin?.positionId, origin?.incomeId,
    origin?.fundingId, ...limits.map(limit => limit.ruleId)].filter((id): id is string => !!id);
  return {
    taxYear, entityId: origin?.allocationId ?? origin?.positionId ?? accountId,
    relatedIds: [...new Set(relatedIds)], operation: origin?.incomeId ? "payroll contribution" : "contribution",
    character: policy.character, personId: policy.personId, householdId: policy.householdId, accountId,
    factsYear: String(policy.facts.taxYear),
    ...(origin ?? {}),
    ...(plans.length === 1 ? { sponsorId: plans[0]!.bucketKey.slice("401k_additions:".length) } : {}),
    ...(binding ? { ruleId: binding.ruleId, ruleKind: binding.kind } : {}),
  };
}
