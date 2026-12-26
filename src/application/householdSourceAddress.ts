import { domainId } from "../identity/index.js";

export interface HouseholdSourceSetAddress {
  readonly publisherId: string;
  readonly runId: string;
}

export const householdSourceAddressPart = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/;

export function householdSourceSetAddress(value: unknown): HouseholdSourceSetAddress | undefined {
  if (!value || typeof value !== "object" || Reflect.ownKeys(value).length !== 2) return undefined;
  const { publisherId, runId } = value as Partial<HouseholdSourceSetAddress>;
  if (typeof publisherId !== "string" || typeof runId !== "string" || !householdSourceAddressPart.test(publisherId)) return undefined;
  try {
    return Object.freeze({ publisherId, runId: domainId("run", runId) });
  } catch { return undefined; }
}
