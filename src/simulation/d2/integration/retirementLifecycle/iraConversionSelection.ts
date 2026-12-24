import { civilDate, type CivilDate } from "../../../../time/index.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../run.js";

export const conversionRoles = ["custody", "instruction", "permission", "history"] as const;
export type ConversionRole = typeof conversionRoles[number];
export type ConversionSourceFamily = "traditional_ira" | "sep_ira" | "simple_ira";
export interface ConversionOriginalPin {
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly digest: string;
}
export interface IraConversionSelection {
  readonly scenarioId: string;
  readonly householdId: string;
  readonly personId: string;
  readonly sourceAccountId: string;
  readonly destinationAccountId: string;
  readonly sourceFamily: ConversionSourceFamily;
  readonly effectiveAt: CivilDate;
  readonly operationId: string;
  readonly originals: Readonly<Record<ConversionRole, ConversionOriginalPin>>;
}

export function iraConversionSelection(input: IraConversionSelection): IraConversionSelection {
  const { scenarioId, householdId, personId, sourceAccountId, destinationAccountId, sourceFamily, effectiveAt, operationId } = input;
  const originals = Object.fromEntries(conversionRoles.map(role => {
    const { publisherId, sourceId, revisionId, digest } = input.originals[role];
    return [role, { publisherId, sourceId, revisionId, digest }];
  })) as IraConversionSelection["originals"];
  const selection = { scenarioId, householdId, personId, sourceAccountId, destinationAccountId, sourceFamily,
    effectiveAt: civilDate(effectiveAt), operationId, originals };
  const token = (value: string): boolean => typeof value === "string" && value.trim().length > 0 && value.length <= 200;
  if (canonicalSerialize(input) !== canonicalSerialize(selection) || sourceAccountId === destinationAccountId ||
      !["traditional_ira", "sep_ira", "simple_ira"].includes(sourceFamily) ||
      ![scenarioId, householdId, personId, sourceAccountId, destinationAccountId, operationId].every(token) ||
      new Set(Object.values(originals).map(pin => pin.publisherId)).size !== conversionRoles.length ||
      Object.values(originals).some(pin => ![pin.publisherId, pin.sourceId, pin.revisionId].every(token) || !/^ira-conversion-original\/v1:sha256:[a-f0-9]{64}$/.test(pin.digest)))
    throw new Error("IRA_CONVERSION_INVALID_SELECTION");
  return immutableConfiguration(selection);
}
