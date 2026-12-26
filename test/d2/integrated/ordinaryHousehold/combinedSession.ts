import { registerHouseholdSourceSetPublisher, type HouseholdOriginalSourceSet } from "../../../../src/application/householdSourceSelection.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { healthCase } from "../jointHousehold/s8FiveBExisting/health.js";
import { request } from "../jointHousehold/s8FiveBExisting/household.js";

const publisherId = "test-household-directory-combined";

export function installCombinedSession() {
  const fixture = healthCase("elected", 2, "ordinary-session", "benefits_debt_treasury_premium");
  const { compiler } = fixture.message.request;
  const { benefitSources, fixedIncomeSources, fsaCashSource } = compiler;
  const { consumerDebtSources, executionProfiles } = compiler.liabilities!;
  const sources: HouseholdOriginalSourceSet = { benefitSources: benefitSources!, fixedIncomeSources: fixedIncomeSources!,
    fsaCashSource: fsaCashSource!, consumerDebtSources: consumerDebtSources!, consumerLoanProfiles: executionProfiles };
  registerHouseholdSourceSetPublisher({ publisherId, select: query => {
    if (canonicalSerialize(query.context) !== canonicalSerialize(fixture.runContext)) return undefined;
    return { status: "selected", sources };
  } });
  return fixture;
}

export const combinedBaseline = (fixture: ReturnType<typeof installCombinedSession>) =>
  request(fixture.model, 2, fixture.runContext.runId, { originalSourceSet: { publisherId, runId: fixture.runContext.runId } });
