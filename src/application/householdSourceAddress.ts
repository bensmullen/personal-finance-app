export interface HouseholdSourceSetAddress {
  readonly publisherId: string;
  readonly selectionId: string;
}

export const householdSourceAddressPart = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/;

export function householdSourceSetAddress(value: unknown): HouseholdSourceSetAddress | undefined {
  if (!value || typeof value !== "object" || Reflect.ownKeys(value).length !== 2) return undefined;
  const { publisherId, selectionId } = value as Partial<HouseholdSourceSetAddress>;
  if (typeof publisherId !== "string" || typeof selectionId !== "string" ||
      !householdSourceAddressPart.test(publisherId) || !householdSourceAddressPart.test(selectionId)) return undefined;
  return Object.freeze({ publisherId, selectionId });
}
