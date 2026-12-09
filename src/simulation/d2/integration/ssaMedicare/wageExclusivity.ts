import { domainId } from "../../../../identity/index.js";
import type { SsaPayableEvidence } from "../../../../semantics/settlement.js";
import type { RunContext } from "../../../run.js";
import type { RecurringIncomeStream } from "../../../verticalSlice2.js";
import { qualifyDistinctWage, wageStreamOriginal } from "../householdWages/index.js";
import { fail } from "./nativeHouseholdOriginalBridge/qualification.js";

export function recheckDistinctWages(wages: readonly RecurringIncomeStream[], p: SsaPayableEvidence,
  hasOriginals: boolean, context: RunContext): void {
  for (const wage of wages) {
    if (wage.ownerId !== p.recipientId || wage.start > p.paymentAt || wage.end !== undefined && wage.end <= p.paymentAt) continue;
    if (!hasOriginals) fail("SSA_EXCLUSIVE_REPRESENTATION_REQUIRED", "Wage exclusivity requires independently authenticated SSA originals");
    if (wage.householdWageSource === undefined) fail("SSA_EXCLUSIVE_REPRESENTATION_REQUIRED", "Independent employer original required");
    try {
      qualifyDistinctWage(wage.householdWageSource!, wageStreamOriginal(wage), { runId: context.runId, asOf: context.asOf, dataCutoff: context.dataCutoff,
        householdId: domainId("household", p.householdId), personId: domainId("person", p.recipientId),
        bankAccountId: wage.depositAccountId, direction: "credit", eventAt: p.paymentAt, eventId: `ssa-exclusivity:${p.paymentId}` });
    } catch { fail("SSA_EXCLUSIVE_REPRESENTATION_REQUIRED", "Overlapping wage lacks independent current employer authority"); }
  }
}
