import { ValidationError } from "../../../../diagnostics/index.js";
import type { AuthoritativeState, D2SourceQualification } from "../../../../state/index.js";
import type { Period } from "../../../../time/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import type { RunContext } from "../../../run.js";
import type { HouseholdWorkDescriptor } from "../../../intraperiodScheduler.js";

export const fsaCashParticipantId = "d2_fsa_cash";
export const legacyFsaCashCodec = "d2-fsa-cash/v1";
export const fsaCashCodec = "d2-fsa-cash/v2";
export const runFsaCashCodec = "d2-fsa-cash-run/v1";

export type FsaCashIncompleteReason = Extract<D2SourceQualification, { status: "incomplete" }>["reason"];
export class FsaCashIncomplete extends ValidationError {
  readonly seam = "S7";
  readonly coverage = "incomplete";
  constructor(readonly reason: FsaCashIncompleteReason, detail: string) {
    super({ severity: "error", code: reason, entityType: "fsa_cash", message: `S7 FSA_CASH_INCOMPLETE: ${reason}: ${detail}` });
  }
}

type FsaCashFactoryAuthority = {
  readonly owns: (participant: object) => boolean;
  readonly observe: (participant: HouseholdKernelParticipant, context: RunContext, period?: Period, committed?: AuthoritativeState) => void;
  readonly verifyIndependence: (participant: HouseholdKernelParticipant, context: RunContext, lineage: ReadonlySet<string>) => void;
  readonly payrollPredecessor: (descriptor: HouseholdWorkDescriptor) => string | undefined;
};
let factory: FsaCashFactoryAuthority | undefined;

// Installed once by the factory module. Only that module can add objects to its
// private ownership set and install callbacks for those objects.
export function installFsaCashFactoryAuthority(authority: FsaCashFactoryAuthority): void {
  if (factory) throw new Error("FSA_CASH_FACTORY_AUTHORITY_DUPLICATE");
  factory = Object.freeze({ ...authority });
}

export const ownsFsaCashParticipant = (participant: object): boolean => factory?.owns(participant) === true;

export function assertFsaCashFactoryIdentity(participant: HouseholdKernelParticipant): void {
  const { id, portableCodec } = participant;
  if ((id === fsaCashParticipantId || portableCodec === legacyFsaCashCodec ||
      portableCodec === fsaCashCodec || portableCodec === runFsaCashCodec) && !ownsFsaCashParticipant(participant))
    throw new FsaCashIncomplete("source_not_qualified", "FSA cash execution requires the canonical factory");
}

export function observeFsaCashRunSources(participants: readonly HouseholdKernelParticipant[] | undefined, context: RunContext,
  period?: Period, committed?: AuthoritativeState): void {
  for (const participant of participants ?? []) {
    if (factory?.owns(participant)) factory.observe(participant, context, period, committed);
  }
}

export function verifyFsaCashExpenseIndependence(participant: HouseholdKernelParticipant, context: RunContext,
  lineage: ReadonlySet<string>): void {
  if (!factory?.owns(participant))
    throw new FsaCashIncomplete("source_not_qualified", "Missing genuine FSA cash factory authority");
  factory.verifyIndependence(participant, context, lineage);
}

interface OwnedPreparationAttempt {
  readonly runContext: RunContext;
}
type PreparationReader = (input: object) => OwnedPreparationAttempt | undefined;
let preparationReader: PreparationReader | undefined;
export function installFsaCashPreparationReader(read: PreparationReader): void {
  if (preparationReader) throw new Error("FSA_CASH_PREPARATION_READER_DUPLICATE");
  preparationReader = read;
}
export const fsaCashPreparationAttempt: PreparationReader = input => preparationReader?.(input);

// The canonical FSA participant establishes these edges from an independently
// qualified compact predecessor during period preparation. Both evaluators
// use the same authenticated edge when constructing their scheduling graph.
export function withFsaPayrollPredecessor(descriptor: HouseholdWorkDescriptor): HouseholdWorkDescriptor {
  const predecessor = factory?.payrollPredecessor(descriptor);
  return predecessor === undefined ? descriptor : Object.freeze({ ...descriptor,
    dependsOn: Object.freeze([...new Set([...descriptor.dependsOn, predecessor])].sort()) });
}
