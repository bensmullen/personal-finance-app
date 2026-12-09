import type { HouseholdKernelParticipant } from "../householdExecution.js";

export const mixedMedicareRouteCodec = "d2-medicare-routes/v1";

/** Portable configuration identity. Executable callbacks never cross this boundary. */
export interface PortableHouseholdParticipant {
  readonly id: string;
  readonly version: string;
  readonly codec: string;
  readonly economicInputs: unknown;
}
export interface HouseholdParticipantCodec {
  readonly codec: string;
  readonly restore: (inputs: unknown) => HouseholdKernelParticipant;
  readonly owns?: (participant: HouseholdKernelParticipant) => boolean;
}
const codecs = new Map<string, HouseholdParticipantCodec>();
const restoredDomainMechanics = new WeakSet<HouseholdKernelParticipant>();
export const isRestoredDomainMechanicsParticipant = (participant: HouseholdKernelParticipant): boolean =>
  restoredDomainMechanics.has(participant);
export const registerHouseholdParticipantCodec = (codec: HouseholdParticipantCodec): void => {
  if (codecs.has(codec.codec)) throw new Error(`HOUSEHOLD_PARTICIPANT_CODEC_DUPLICATE: ${codec.codec}`);
  codecs.set(codec.codec, Object.freeze(codec));
};
export const portableHouseholdParticipant = (participant: HouseholdKernelParticipant): PortableHouseholdParticipant => {
  const codec = participant.portableCodec === undefined ? undefined : codecs.get(participant.portableCodec);
  if (codec === undefined)
    throw new Error(`HOUSEHOLD_PARTICIPANT_CODEC_UNAVAILABLE: ${participant.id}/${participant.version}`);
  if (codec.owns !== undefined && !codec.owns(participant))
    throw new Error("HOUSEHOLD_PARTICIPANT_CODEC_MISMATCH: unowned participant");
  return Object.freeze({ id: participant.id, version: participant.version, codec: codec.codec, economicInputs: participant.economicInputs });
};
export const restoreHouseholdParticipant = (input: PortableHouseholdParticipant): HouseholdKernelParticipant => {
  const codec = codecs.get(input.codec);
  if (codec === undefined) throw new Error(`HOUSEHOLD_PARTICIPANT_CODEC_UNAVAILABLE: ${input.codec}`);
  const participant = codec.restore(input.economicInputs);
  if (participant.id !== input.id || participant.version !== input.version || participant.portableCodec !== input.codec ||
      codec.owns !== undefined && !codec.owns(participant))
    throw new Error("HOUSEHOLD_PARTICIPANT_CODEC_MISMATCH: immutable participant identity changed");
  if (input.codec === "domain-mechanics/v1") restoredDomainMechanics.add(participant);
  return participant;
};
