// Installed only by the CI browser host. Requests below are independent of
// the provider fixtures. Changing even a cent requires a new publication.
import { registerHouseholdSourceSetPublisher } from "../../src/application/householdSourceSelection.js";
import { changeRequest } from "../../src/application/planningRequests.js";
import { modeledPayrollKey } from "../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { canonicalSerialize } from "../../src/simulation/run.js";
import { family } from "../../test/d2/integrated/jointHousehold/s8FiveBExisting/household.js";
import { scenario } from "../../test/d2/integrated/jointHousehold/s8FiveBExisting/scenario.js";
import { model as medicareModel, sourceSet, type installMedicareSession } from "../../test/d2/integrated/ordinaryHousehold/medicareSession.js";

export const medicareAddress = { ...sourceSet(2), publisherId: "ci-coverage-review" };
export function coverageReview() {
  const claim = changeRequest(medicareModel(), { id: "a4890000-0000-4000-8000-000000000011", goal: "social",
    answers: { person: family.worker, kind: "own", date: "2026-01-01", quoted: "2025-12-01", amount: "1000.01" } });
  return changeRequest(claim, { id: "a4890000-0000-4000-8000-000000000012", goal: "medicare",
    answers: { person: family.worker, date: "2026-01-01", kind: "enrolled", part: "B", amount: "77.30", route: "benefit" } });
}

export function installPlanningReview(medicare?: ReturnType<typeof installMedicareSession>) {
  const runId = "a4890000-0000-4000-8000-000000000013";
  const address = { publisherId: "ci-pension-and-treasury", runId };
  const fixture = scenario("review-489", runId, { months: 2, ssa: false });
  const pension = changeRequest(fixture.model, { id: "a4890000-0000-4000-8000-000000000014", goal: "pension",
    answers: { person: family.retiree, sponsor: "Foundry", date: "2026-01-19", form: "single", quoted: "2025-12-05", amount: "740.47" } });
  const model = changeRequest(pension, { id: "a4890000-0000-4000-8000-000000000015", goal: "treasury",
    answers: { holding: family.ee, kind: "redemption", date: "2026-01-23", bank: family.checking } });
  if (medicare) {
    const coverage = coverageReview();
    for (const { publisherId, draft, context, sources } of [
      { publisherId: address.publisherId, draft: model, context: fixture.runContext,
        sources: { benefitSources: { pension: [fixture.pension.selection] }, fixedIncomeSources: fixture.treasury!.selections } },
      { publisherId: medicareAddress.publisherId, draft: coverage, context: medicare.runs[0]!.context,
        sources: { medicareMonths: medicare.runs[0]!.months.map(month => month.input) } },
    ]) {
      const key = modeledPayrollKey(draft);
      registerHouseholdSourceSetPublisher({ publisherId, select: query =>
        query.modelId === draft.modelId && query.modelFingerprint === key && query.householdId === family.household &&
        query.memberIds.includes(family.worker) && query.memberIds.includes(family.retiree) &&
        !query.scenarioFingerprint && canonicalSerialize(query.context) === canonicalSerialize(context)
          ? { status: "selected", sources } : undefined });
    }
  }
  return { address, model };
}
