import { failValidation } from "../../../../diagnostics/index.js";
import { instant, type Instant } from "../../../../time/index.js";
import type { RunContext } from "../../../run.js";

export type ConsumerDebtFamily = "auto" | "student" | "heloc" | "credit_card";

/** One address in an independently registered publisher's original inventory. */
export interface ConsumerDebtOriginalAddress {
  readonly publisherId: string;
  readonly locator: string;
  readonly revisionId: string;
}

/** Portable intent. Actual authority requires the publisher's own scoped read. */
export interface ConsumerDebtSourceBinding {
  readonly version: "b1-debt-source/v1";
  readonly family: ConsumerDebtFamily;
  readonly liabilityId: string;
  readonly householdId: string;
  readonly personId: string;
  readonly legalOwnerId: string;
  readonly bankAccountId: string;
  readonly scenarioId: string;
  readonly issuerId: string;
  readonly issuerAccountId: string;
  readonly issuer: ConsumerDebtOriginalAddress;
  /** Optional separate publication series for issuer service or allocation originals. */
  readonly serviceIssuer?: ConsumerDebtOriginalAddress;
  readonly bank: ConsumerDebtOriginalAddress;
}

export type ConsumerDebtRunScope = Pick<RunContext, "runId" | "scenarioId" | "asOf" | "dataCutoff" | "simulationStart" | "simulationEnd">;

export const legacyConsumerHelocDrawCodec = "b1-heloc-draw-original/v1";
export const consumerHelocDrawCodec = "b1-heloc-draw-original/v2";
export const legacyConsumerCardOriginalCodec = "b1-card-cycle-original/v1";
export const consumerCardOriginalCodec = "b1-card-cycle-original/v2";

export function hasCurrentRevolvingDebt(executable: Pick<import("../../../householdExecution.js").ExecutableHouseholdProjection, "participants">): boolean {
  return executable.participants?.some(participant => participant.portableCodec === consumerHelocDrawCodec ||
    participant.portableCodec === consumerCardOriginalCodec) === true;
}

export function hasBoundConsumerDebt(executable: Pick<import("../../../householdExecution.js").ExecutableHouseholdProjection,
  "liabilityInput" | "participants">): boolean {
  return executable.liabilityInput?.loans.some(loan => loan.originalSource?.version === "fixed-loan-original-reference/v2") === true ||
    hasCurrentRevolvingDebt(executable) || executable.participants?.some(participant =>
      participant.portableCodec === legacyConsumerHelocDrawCodec ||
      participant.portableCodec === legacyConsumerCardOriginalCodec) === true;
}

export interface ConsumerDebtOriginalQuery {
  readonly version: "b1-debt-original-query/v1";
  readonly binding: ConsumerDebtSourceBinding;
  readonly run: ConsumerDebtRunScope;
  readonly eventAt: Instant;
  readonly issuerPurpose?: "card_payment" | "heloc_service" | "heloc_payment";
  readonly bankEvent?: { readonly eventId: string; readonly direction: "credit" | "debit" };
}

export interface BoundFixedLoanSource {
  readonly version: "fixed-loan-original-reference/v2";
  readonly publisherId: string;
  readonly lenderId: string;
  readonly lenderAccountId: string;
  readonly contractSourceId: string;
  readonly binding: ConsumerDebtSourceBinding;
  readonly run: ConsumerDebtRunScope;
}

export function rejectConsumerDebtSource(message: string): never {
  return failValidation({ severity: "error", code: "B1_DEBT_ORIGINAL_NOT_ADMITTED", entityType: "consumer_debt_source", message });
}

export function consumerDebtOriginalQuery(binding: ConsumerDebtSourceBinding, context: ConsumerDebtRunScope, eventAt: Instant,
  bankEvent?: ConsumerDebtOriginalQuery["bankEvent"], issuerPurpose?: ConsumerDebtOriginalQuery["issuerPurpose"]): ConsumerDebtOriginalQuery {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  if (binding.scenarioId !== scenarioId || dataCutoff > asOf || eventAt < simulationStart || eventAt >= simulationEnd ||
      [eventAt, asOf, dataCutoff, simulationStart, simulationEnd].some(value => instant(value) !== value))
    rejectConsumerDebtSource("Original query must match the selected scenario and actual run observation");
  return Object.freeze({ version: "b1-debt-original-query/v1", binding,
    run: Object.freeze({ runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd }), eventAt,
    ...(issuerPurpose === undefined ? {} : { issuerPurpose }),
    ...(bankEvent === undefined ? {} : { bankEvent: Object.freeze({ eventId: bankEvent.eventId, direction: bankEvent.direction }) }) });
}
