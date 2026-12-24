import { civilDate } from "../../../../time/index.js";
import { canonicalSerialize } from "../../../run.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import type { DistributionBinding, OriginalRole } from "../../education/529/distributionOriginalBinding/types.js";
import type { RothSourceBinding } from "../../education/529/rothTransfer/sourceBinding/index.js";

/** A source address only. The authenticated trustee supplies the gross. */
export interface EducationCashSelection {
  readonly scenarioId: string;
  readonly identity: DistributionBinding["identity"];
  readonly event: Omit<DistributionBinding["event"], "gross">;
  readonly originals: DistributionBinding["originals"];
}
export interface EducationRothSelection {
  readonly scenarioId: string;
  readonly binding: RothSourceBinding;
}

const roles: readonly OriginalRole[] = ["plan", "funding", "law", "usage", "trustee", "route", "tuition", "adjustments", "payment"];
const token = (value: string): boolean => typeof value === "string" && value.trim().length > 0 && value.length <= 200;

export function educationCashSelection(input: EducationCashSelection): EducationCashSelection {
  const { identity: i, event: e, originals } = input;
  const { tuition } = i;
  const selection: EducationCashSelection = {
    scenarioId: input.scenarioId,
    identity: { householdId: i.householdId, ownerId: i.ownerId, beneficiaryId: i.beneficiaryId,
      planId: i.planId, providerId: i.providerId, planAccountId: i.planAccountId, sourceAccountId: i.sourceAccountId,
      destinationAccountId: i.destinationAccountId, payeeId: i.payeeId, tuition: tuition === null ? null : {
        paidExpenseId: tuition.paidExpenseId, economicExpenseId: tuition.economicExpenseId, studentId: tuition.studentId,
        institutionId: tuition.institutionId, termId: tuition.termId,
      } },
    event: { eventId: e.eventId, operationId: e.operationId, claimId: e.claimId, kind: e.kind,
      effectiveAt: civilDate(e.effectiveAt), cutoff: civilDate(e.cutoff), taxYear: e.taxYear },
    originals: Object.fromEntries(roles.flatMap(role => {
      const pin = originals[role];
      return pin === undefined ? [] : [[role, { producerId: pin.producerId, sourceId: pin.sourceId, version: pin.version, digest: pin.digest }]];
    })),
  };
  const values = Object.values(selection.identity).filter((value): value is string => typeof value === "string");
  if (canonicalSerialize(input) !== canonicalSerialize(selection) || ![input.scenarioId, ...values, ...Object.values(tuition ?? {}), e.eventId, e.operationId, e.claimId].every(token) ||
      !["qualified_distribution", "nonqualified_distribution"].includes(e.kind) ||
      e.effectiveAt !== e.cutoff || Number(e.effectiveAt.slice(0, 4)) !== e.taxYear ||
      Object.values(selection.originals).some(pin => ![pin.producerId, pin.sourceId, pin.version, pin.digest].every(token)))
    throw new Error("EDUCATION_CASH_INVALID_SELECTION");
  return immutableConfiguration(selection);
}

export function educationRothSelection(input: EducationRothSelection): EducationRothSelection {
  const { scenarioId, binding: { identity: i, event: e, originals } } = input;
  const pins = Object.fromEntries((["plan", "trustee", "law", "annual", "compensation"] as const).map(role => {
    const { providerId, sourceId, version, digest } = originals[role];
    return [role, { providerId, sourceId, version, digest }];
  })) as RothSourceBinding["originals"];
  const selection: EducationRothSelection = { scenarioId, binding: { identity: {
    householdId: i.householdId, ownerId: i.ownerId, beneficiaryId: i.beneficiaryId, planId: i.planId, providerId: i.providerId,
    planAccountId: i.planAccountId, sourceAccountId: i.sourceAccountId, holdingId: i.holdingId,
    destinationAccountId: i.destinationAccountId, receivingTrusteeId: i.receivingTrusteeId,
  }, event: { eventId: e.eventId, operationId: e.operationId, claimId: e.claimId, effectiveAt: civilDate(e.effectiveAt),
    knownAt: civilDate(e.knownAt), taxYear: e.taxYear }, originals: pins } };
  if (canonicalSerialize(input) !== canonicalSerialize(selection) || !token(scenarioId)) throw new Error("EDUCATION_ROTH_INVALID_SELECTION");
  return immutableConfiguration(selection);
}

