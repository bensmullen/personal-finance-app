import { civilDate, type CivilDate } from "../../../../time/index.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../run.js";
import type { HouseholdBankRoutePin } from "../../../../state/index.js";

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
  readonly sourceFamily: ConversionSourceFamily | "bank_cash";
  readonly movement?: "direct_traditional_rollover" | "nondeductible_regular_contribution";
  readonly effectiveAt: CivilDate;
  readonly operationId: string;
  readonly originals: Readonly<Record<ConversionRole, ConversionOriginalPin>>;
  readonly compensationOriginal?: ConversionOriginalPin;
  readonly bankFunding?: HouseholdBankRoutePin;
}

export function iraConversionSelection(input: IraConversionSelection): IraConversionSelection {
  const { scenarioId, householdId, personId, sourceAccountId, destinationAccountId, sourceFamily, effectiveAt, operationId, movement, compensationOriginal, bankFunding } = input;
  const pin = ({ publisherId, sourceId, revisionId, digest }: ConversionOriginalPin) => ({ publisherId, sourceId, revisionId, digest });
  const originals = Object.fromEntries(conversionRoles.map(role => {
    return [role, pin(input.originals[role])];
  })) as IraConversionSelection["originals"];
  const selection: IraConversionSelection = { scenarioId, householdId, personId, sourceAccountId, destinationAccountId, sourceFamily,
    effectiveAt: civilDate(effectiveAt), operationId, originals, ...(movement === undefined ? {} : { movement }),
    ...(compensationOriginal === undefined ? {} : { compensationOriginal: pin(compensationOriginal) }),
    ...(bankFunding === undefined ? {} : { bankFunding: {
      version: bankFunding.version, publisherId: bankFunding.publisherId, sourceId: bankFunding.sourceId,
      revisionId: bankFunding.revisionId, digest: bankFunding.digest, accountKind: bankFunding.accountKind,
      ...(bankFunding.personOwnerId === undefined ? {} : { personOwnerId: bankFunding.personOwnerId }),
    } }) };
  const token = (value: string): boolean => typeof value === "string" && value.trim().length > 0 && value.length <= 200;
  const regular = movement === "nondeductible_regular_contribution";
  const pins = [...Object.values(originals), ...(compensationOriginal === undefined ? [] : [compensationOriginal])];
  if (canonicalSerialize(input) !== canonicalSerialize(selection) || sourceAccountId === destinationAccountId ||
      (regular ? sourceFamily !== "bank_cash" : !["traditional_ira", "sep_ira", "simple_ira"].includes(sourceFamily)) ||
      (movement !== undefined && movement !== "direct_traditional_rollover" && !regular) || regular !== (compensationOriginal !== undefined) ||
      (bankFunding !== undefined && (!regular || bankFunding.version !== "household-bank-route/v1" ||
        bankFunding.personOwnerId !== personId || !["checking", "savings"].includes(bankFunding.accountKind) ||
        ![bankFunding.publisherId, bankFunding.sourceId, bankFunding.revisionId].every(token) ||
        !/^sha256:[a-f0-9]{64}$/.test(bankFunding.digest) || pins.some(pin => pin.publisherId === bankFunding.publisherId))) ||
      ![scenarioId, householdId, personId, sourceAccountId, destinationAccountId, operationId].every(token) ||
      new Set(pins.map(pin => pin.publisherId)).size !== pins.length ||
      pins.some(pin => ![pin.publisherId, pin.sourceId, pin.revisionId].every(token) || !/^ira-conversion-original\/v1:sha256:[a-f0-9]{64}$/.test(pin.digest)))
    throw new Error("IRA_CONVERSION_INVALID_SELECTION");
  // Keep older selections decodable. Regular funding without a BANK pin fails
  // source admission, including when an older artifact is replayed.
  return immutableConfiguration(selection);
}
