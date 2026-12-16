import type { PortableModelEnvelope } from "../../model/modelVersion.js";
import { createRunContext, type RunContext } from "../../simulation/run.js";
import { createRunBoundFsaCashParticipant, type FsaCashRunReference } from "../../simulation/d2/integration/fsaCash/index.js";
import { modeledPayrollKey } from "../../simulation/d2/integration/householdWages/modeledPayroll.js";
import type { ExecutableHouseholdProjection } from "../../simulation/householdExecution.js";
import { resolveHouseholdScope } from "./shared.js";
import { ValidationError } from "../../diagnostics/index.js";

export type { FsaCashRunReference };

export function bindFsaCashForRun(model: PortableModelEnvelope, reference: FsaCashRunReference,
  executable: ExecutableHouseholdProjection, context: RunContext): ExecutableHouseholdProjection {
  const scope = resolveHouseholdScope(model);
  if (scope.status !== "compiled" || executable.scenarioIdentity !== context.scenarioId)
    throw new ValidationError({ severity: "error", code: "FSA_CASH_RUN_SCOPE_INVALID", entityType: "household_projection",
      message: "FSA cash requires the selected canonical household and scenario." });
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = createRunContext(context);
  const participant = createRunBoundFsaCashParticipant({ reference, scope: {
    run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd }, modelFingerprint: modeledPayrollKey(model),
    householdId: scope.value.householdId, memberIds: [...scope.value.memberIds].sort(),
  } });
  return { ...executable, participants: [...(executable.participants ?? []), participant] };
}
