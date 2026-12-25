import { civilDate } from "../../../../time/index.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../run.js";
import type { BindingRequest } from "../../retirement/plans/originalBinding/types.js";
import type { PlanFamily } from "../../retirement/plans/index.js";
import type { HouseholdEconomicOriginalReference } from "../../../../state/index.js";

export interface WorkplaceCashSelection {
  readonly scenarioId: string;
  readonly householdId: string;
  readonly personId: string;
  readonly destinationAccountId: string;
  readonly family: PlanFamily;
  readonly effectiveAt: BindingRequest["asOf"];
  readonly operationId: string;
  readonly publicationScope?: "operation";
  readonly pins: BindingRequest["pins"];
  readonly payroll?: { readonly incomeId: string; readonly bankAccountId: string;
    readonly bank: { readonly publisherId: string; readonly sourceId: string }; readonly original: HouseholdEconomicOriginalReference };
}

export type WorkplaceCashSource = WorkplaceCashSelection | readonly WorkplaceCashSelection[];
const isWorkplaceSchedule = (source: WorkplaceCashSource): source is readonly WorkplaceCashSelection[] => Array.isArray(source);

export function workplaceCashSelections(source: WorkplaceCashSource | undefined): readonly WorkplaceCashSelection[] {
  if (source === undefined) return [];
  if (!isWorkplaceSchedule(source)) return [workplaceCashSelection(source)];
  if (source.length === 0 || source.length > 256 || new Set(source.map(row => row.operationId)).size !== source.length)
    throw new Error("WORKPLACE_CASH_INVALID_SCHEDULE");
  return Object.freeze(source.map(workplaceCashSelection).sort((a, b) =>
    a.effectiveAt.localeCompare(b.effectiveAt) || a.operationId.localeCompare(b.operationId)));
}

export function workplaceCashSource(source: WorkplaceCashSource): WorkplaceCashSource {
  return isWorkplaceSchedule(source) ? workplaceCashSelections(source) : workplaceCashSelection(source);
}

export function workplaceCashSelection(input: WorkplaceCashSelection): WorkplaceCashSelection {
  const { scenarioId, householdId, personId, destinationAccountId, family, effectiveAt, operationId, publicationScope, pins, payroll } = input;
  const selection = { scenarioId, householdId, personId, destinationAccountId, family, effectiveAt: civilDate(effectiveAt), operationId,
    pins: pins.map(({ role, publisherId, sourceId, originalId, version, digest }) => ({ role, publisherId, sourceId, originalId, version, digest })),
    ...(publicationScope === undefined ? {} : { publicationScope }),
    ...(payroll === undefined ? {} : { payroll: { incomeId: payroll.incomeId, bankAccountId: payroll.bankAccountId,
      bank: { publisherId: payroll.bank.publisherId, sourceId: payroll.bank.sourceId }, original: { version: payroll.original.version,
        family: payroll.original.family, publisherId: payroll.original.publisherId, sourceId: payroll.original.sourceId,
        revisionId: payroll.original.revisionId, digest: payroll.original.digest } } }),
  };
  if (canonicalSerialize(selection) !== canonicalSerialize(input) || pins.length !== 4 ||
      (publicationScope !== undefined && publicationScope !== "operation") ||
      ![scenarioId, householdId, personId, destinationAccountId, operationId].every(id => typeof id === "string" && id.trim().length > 0 && id.length <= 200))
    throw new Error("WORKPLACE_CASH_INVALID_SELECTION");
  return immutableConfiguration(selection);
}
