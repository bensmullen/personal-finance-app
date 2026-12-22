import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import type { RunContext } from "../../../run.js";
import { isSsaMedicareAuthorityParticipant } from "../../../../state/index.js";

// The SSA factory installs the observer on its exact immutable participant.
// Importing this bridge does not initialize the SSA posting authority.
const observers = new WeakMap<HouseholdKernelParticipant, (context: RunContext) => void>();

export function bindSsaNonpaymentObservation(participant: HouseholdKernelParticipant, observe: (context: RunContext) => void): void {
  if (!isSsaMedicareAuthorityParticipant(participant) || observers.has(participant))
    throw new Error("SSA_NONPAYMENT_OBSERVER_NOT_ADMITTED");
  observers.set(participant, observe);
}

export function observeSsaNonpaymentSources(participants: readonly HouseholdKernelParticipant[] | undefined, context: RunContext): void {
  for (const participant of participants ?? []) if (isSsaMedicareAuthorityParticipant(participant)) {
    const observe = observers.get(participant);
    if (observe === undefined) throw new Error("SSA_NONPAYMENT_OBSERVER_NOT_ADMITTED");
    observe(context);
  }
}
