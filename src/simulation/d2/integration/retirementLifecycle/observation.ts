import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import type { RunContext } from "../../../run.js";
import { observeSelectedRetirementCashSources, ownsSelectedRetirementCash } from "../retirementCash/index.js";
import { observeEducationCashSources, ownsEducationCash } from "./educationCash.js";
import { observeEducationRothSources, ownsEducationRoth } from "./educationRoth.js";
import { observeWorkplaceCashSources, ownsWorkplaceCash } from "./workplaceCash.js";
import { observeIraConversionSources, ownsIraConversion } from "./iraConversion.js";
import { observeIraCloseoutSources, ownsIraCloseout } from "./iraCloseout.js";

export const ownsRunBoundLifecycleCash = (participant: HouseholdKernelParticipant): boolean =>
  ownsEducationCash(participant) || ownsEducationRoth(participant) || ownsWorkplaceCash(participant) || ownsIraConversion(participant) || ownsIraCloseout(participant);

export const ownsLifecycleCash = (participant: HouseholdKernelParticipant): boolean =>
  ownsSelectedRetirementCash(participant) || ownsRunBoundLifecycleCash(participant);

export const isRunBoundLifecycleCashOperation = (operationClass: string | undefined): boolean =>
  operationClass === "education:529_cash_distribution" || operationClass === "education:529_roth_transfer" ||
  operationClass === "retirement:workplace_cash_deposit" || operationClass === "retirement:ira_conversion" ||
  operationClass === "retirement:ira_regular_contribution" || operationClass === "retirement:ira_rollover" ||
  operationClass === "retirement:ira_annual_closeout";

export function observeLifecycleCashSources(participants: readonly HouseholdKernelParticipant[] | undefined, run: RunContext): void {
  observeSelectedRetirementCashSources(participants, run);
  observeEducationCashSources(participants, run);
  observeEducationRothSources(participants, run);
  observeWorkplaceCashSources(participants, run);
  observeIraConversionSources(participants, run);
  observeIraCloseoutSources(participants, run);
}
