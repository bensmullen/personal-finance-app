import { ValidationError } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import { registerHouseholdCallbackOwner } from "../../../../state/index.js";
import { civilDate, type CivilDate } from "../../../../time/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { mixedMedicareRouteCodec, registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { nativeMonthInput, type MedicareRouteMonthDescriptor } from "./monthDescriptor.js";

const participantId = "d2_medicare_routes";
const participantVersion = "medicare-routes/v1";

export interface MixedMedicareRouteConfiguration {
  readonly scope: {
    readonly householdId: string;
    readonly months: readonly CivilDate[];
  };
  readonly descriptors: readonly MedicareRouteMonthDescriptor[];
}

const ownedParticipants = new WeakSet<object>();
const ownsParticipant = (participant: object): boolean => ownedParticipants.has(participant);
const fail = (message: string): never => {
  throw new ValidationError({ severity: "error", code: "MEDICARE_ROUTE_EXECUTION_NOT_ADMITTED", message,
    entityType: "medicare_route" });
};

function exactFields(value: object, names: readonly string[]): void {
  if (value === null || typeof value !== "object" ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
      Reflect.ownKeys(value).length !== names.length ||
      names.some(name => !isDataField(value, name))) fail("Expected the exact mixed Medicare configuration fields");
}

function isDataField(value: object, name: PropertyKey): boolean {
  const field = Object.getOwnPropertyDescriptor(value, name);
  return field?.enumerable === true && Object.hasOwn(field, "value") && field.value !== undefined;
}

function dense<T>(array: readonly T[]): readonly T[] {
  if (!Array.isArray(array) || Object.getPrototypeOf(array) !== Array.prototype ||
      Reflect.ownKeys(array).length !== array.length + 1) fail("Expected a dense Medicare month inventory");
  for (let index = 0; index < array.length; index++)
    if (!isDataField(array, index)) fail("Expected a Medicare month data entry");
  return array;
}

/** Fixes the portable shape and factory identity without granting posting authority. */
export function createMixedMedicareRouteParticipant(input: MixedMedicareRouteConfiguration): HouseholdKernelParticipant {
  exactFields(input, ["scope", "descriptors"]);
  exactFields(input.scope, ["householdId", "months"]);
  const { householdId } = input.scope;
  if (domainId("household", householdId) !== householdId) fail("Invalid mixed Medicare household");
  const months = [...dense(input.scope.months)].sort();
  if (!months.length || months.some(month => civilDate(month) !== month || !month.endsWith("-01")) ||
      new Set(months).size !== months.length) fail("Expected an explicit unique calendar-month scope");
  const descriptors = [...dense(input.descriptors)];
  for (const descriptor of descriptors) nativeMonthInput(descriptor, undefined, true);
  descriptors.sort((a, b) => a.reference.query.period.start.localeCompare(b.reference.query.period.start));
  if (descriptors.length !== months.length || descriptors.some((descriptor, index) =>
    descriptor.reference.query.householdId !== householdId || descriptor.reference.query.period.start !== months[index]))
    fail("Every configured household month requires exactly one descriptor");
  const configuration = immutableConfiguration({ scope: { householdId, months }, descriptors });
  const participant: HouseholdKernelParticipant = Object.freeze({
    id: participantId,
    version: participantVersion,
    portableCodec: mixedMedicareRouteCodec,
    economicInputs: configuration,
    prepare: () => fail("Mixed Medicare execution requires independently admitted run and replay scope"),
  });
  ownedParticipants.add(participant);
  return participant;
}

registerHouseholdCallbackOwner("medicare_routes", ownsParticipant);
registerHouseholdParticipantCodec({ codec: mixedMedicareRouteCodec,
  restore: inputs => createMixedMedicareRouteParticipant(inputs as MixedMedicareRouteConfiguration),
  owns: ownsParticipant });
