import type { PortableModelEnvelope } from "../../model/modelVersion.js";
import { canonicalSerialize, createRunContext, type RunContext } from "../../simulation/run.js";
import { createRunBoundFsaCashParticipant, type FsaCashRunReference } from "../../simulation/d2/integration/fsaCash/index.js";
import { modeledPayrollKey } from "../../simulation/d2/integration/householdWages/modeledPayroll.js";
import type { ExecutableHouseholdProjection, HouseholdKernelParticipant } from "../../simulation/householdExecution.js";
import { resolveHouseholdScope } from "./shared.js";
import { ValidationError } from "../../diagnostics/index.js";

export type { FsaCashRunReference };

export interface SelectedFsaRunBinding {
  readonly version: "selected-fsa-run/v1";
}
interface SelectedFsaRun {
  readonly context: RunContext;
  readonly modelFingerprint: string;
  readonly reference: FsaCashRunReference;
  readonly members: readonly string[];
  readonly participant: HouseholdKernelParticipant;
}
const selectedRuns = new WeakMap<SelectedFsaRunBinding, SelectedFsaRun>();
const invalid = (): never => {
  throw new ValidationError({ severity: "error", code: "FSA_CASH_RUN_SCOPE_INVALID", entityType: "household_projection",
    message: "FSA cash requires the selected canonical household and scenario." });
};

/** Issue only for actual selected execution. An application request carries a
 * source address; only the independently qualified factory supplies member
 * admission and the executable participant. */
export function qualifySelectedFsaRun(model: PortableModelEnvelope, reference: FsaCashRunReference | undefined,
  context: RunContext): SelectedFsaRunBinding | undefined {
  if (reference?.version !== "fsa-cash-run-reference/v2") return undefined;
  const scope = resolveHouseholdScope(model);
  if (scope.status !== "compiled") return invalid();
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = createRunContext(context);
  const modelFingerprint = modeledPayrollKey(model);
  const members = [...scope.value.memberIds].sort();
  const participant = createRunBoundFsaCashParticipant({ reference, scope: {
    run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd }, modelFingerprint,
    householdId: scope.value.householdId, memberIds: members,
  } });
  const binding: SelectedFsaRunBinding = Object.freeze({ version: "selected-fsa-run/v1" });
  selectedRuns.set(binding, { reference: Object.freeze({ ...reference }), context: createRunContext(context),
    modelFingerprint, members: Object.freeze(members), participant });
  return binding;
}

export function selectedFsaRunMembers(model: PortableModelEnvelope, reference: FsaCashRunReference | undefined,
  binding: SelectedFsaRunBinding | undefined): readonly string[] {
  if (binding === undefined) return [];
  const selected = selectedRuns.get(binding);
  if (!selected || !reference || selected.modelFingerprint !== modeledPayrollKey(model) ||
      canonicalSerialize(selected.reference) !== canonicalSerialize(reference)) return invalid();
  return selected.members;
}
export function selectedFsaRunParticipant(binding: SelectedFsaRunBinding | undefined): HouseholdKernelParticipant | undefined {
  if (binding === undefined) return undefined;
  return selectedRuns.get(binding)?.participant ?? invalid();
}

export function bindFsaCashForRun(model: PortableModelEnvelope, reference: FsaCashRunReference,
  executable: ExecutableHouseholdProjection, context: RunContext, binding?: SelectedFsaRunBinding): ExecutableHouseholdProjection {
  const scope = resolveHouseholdScope(model);
  if (scope.status !== "compiled" || executable.scenarioIdentity !== context.scenarioId)
    return invalid();
  if (binding !== undefined) {
    selectedFsaRunMembers(model, reference, binding);
    const selected = selectedRuns.get(binding)!;
    if (canonicalSerialize(selected.context) !== canonicalSerialize(context)) return invalid();
    return executable.participants?.includes(selected.participant) ? executable :
      { ...executable, participants: [...(executable.participants ?? []), selected.participant] };
  }
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = createRunContext(context);
  const participant = createRunBoundFsaCashParticipant({ reference, scope: {
    run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd }, modelFingerprint: modeledPayrollKey(model),
    householdId: scope.value.householdId, memberIds: [...scope.value.memberIds].sort(),
  } });
  return { ...executable, participants: [...(executable.participants ?? []), participant] };
}
