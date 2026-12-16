import type { HouseholdBankEventContext, HouseholdBankRoutePin } from "../../../../state/index.js";
import { instant, type Instant } from "../../../../time/index.js";
import { Money, USD } from "../../../../values/index.js";
import { observeFixedLoanOriginal } from "../fixedLoanOriginalBridge/observation.js";
import { canonicalSerialize } from "../../../run.js";
import { readConsumerDebtOriginal } from "./originals.js";
import { consumerDebtOriginalQuery, rejectConsumerDebtSource, type ConsumerDebtSourceBinding, type ConsumerDebtRunScope } from "./references.js";

export interface ConsumerDebtBankAuthorization {
  readonly authorizationId: string;
  readonly eventId: string;
  readonly eventAt: Instant;
  readonly direction: "credit" | "debit";
  readonly amount: Money;
  readonly dependsOn?: readonly string[];
}

export interface ConsumerDebtBankOriginal {
  readonly householdId: string;
  readonly personId: string;
  readonly accountId: string;
  readonly accountKind: "checking" | "savings";
  readonly accountOwnerId: string;
  readonly authorization?: ConsumerDebtBankAuthorization;
}

function bankDocument(value: unknown): value is ConsumerDebtBankOriginal {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<ConsumerDebtBankOriginal>;
  if (row.accountKind !== "checking" && row.accountKind !== "savings") return false;
  const entry = row.authorization;
  return entry === undefined || (entry !== null && typeof entry === "object" &&
    typeof entry.authorizationId === "string" && entry.authorizationId.trim().length > 0 && entry.authorizationId.length <= 256 &&
    typeof entry.eventId === "string" && entry.eventId.trim().length > 0 && instant(entry.eventAt) === entry.eventAt &&
    (entry.direction === "credit" || entry.direction === "debit") && entry.amount instanceof Money &&
    entry.amount.currency.equals(USD) && entry.amount.amount.fitsScale(USD.minorUnitScale) && entry.amount.isPositive() &&
    (entry.dependsOn === undefined || (Array.isArray(entry.dependsOn) && entry.dependsOn.length <= 32 &&
      new Set(entry.dependsOn).size === entry.dependsOn.length && entry.dependsOn.every((id: unknown) => typeof id === "string" &&
        id.trim() === id && id.length > 0 && id.length <= 512))));
}

export function qualifyConsumerDebtBank(binding: ConsumerDebtSourceBinding, run: ConsumerDebtRunScope,
  event: HouseholdBankEventContext, amount: Money):
  | { readonly kind: "qualified"; readonly pin: HouseholdBankRoutePin; readonly inventoryDigest: string; readonly authorizationId: string;
      readonly dependsOn: readonly string[] }
  | { readonly kind: "debit_permission_denied"; readonly inventoryDigest: string; readonly accountKind?: "checking" | "savings" } {
  if (event.runId !== run.runId || event.asOf !== run.asOf || event.dataCutoff !== run.dataCutoff ||
      event.householdId !== binding.householdId || event.personId !== binding.personId || event.bankAccountId !== binding.bankAccountId)
    rejectConsumerDebtSource("BANK authorization query conflicts with the run or canonical parties");
  const query = consumerDebtOriginalQuery(binding, run, event.eventAt, event);
  const read = () => readConsumerDebtOriginal("bank", query, bankDocument);
  const result = read();
  const digest = (value: ReturnType<typeof read>) => value.status === "qualified" ? value.digest : "unavailable";
  const domain = binding.family === "heloc" || binding.family === "credit_card" ? "consumer_debt_original" : "fixed_loan_original";
  observeFixedLoanOriginal("bank", canonicalSerialize(query), digest(result), () => digest(read()), event.eventAt, domain);
  if (result.status === "unavailable") return { kind: "debit_permission_denied", inventoryDigest: "unavailable" };
  const document = result.original;
  if (document.householdId !== binding.householdId || document.personId !== binding.personId ||
      document.accountId !== binding.bankAccountId || (document.accountOwnerId !== binding.householdId &&
      document.accountOwnerId !== binding.personId)) rejectConsumerDebtSource("BANK original conflicts with account ownership");
  const authorization = document.authorization;
  if (authorization === undefined) return { kind: "debit_permission_denied", inventoryDigest: result.digest, accountKind: document.accountKind };
  if (authorization.eventId !== event.eventId || authorization.eventAt !== event.eventAt ||
      authorization.direction !== event.direction || !authorization.amount.equals(amount))
    rejectConsumerDebtSource("BANK original conflicts with the authorized occurrence, direction or exact amount");
  return { kind: "qualified", authorizationId: authorization.authorizationId, inventoryDigest: result.digest,
    dependsOn: Object.freeze([...(authorization.dependsOn ?? [])].sort()),
    pin: { version: "household-bank-route/v1", accountKind: document.accountKind, publisherId: binding.bank.publisherId,
      sourceId: binding.bank.locator, revisionId: result.revision.revisionId, digest: result.digest,
      ...(document.accountOwnerId === event.personId ? { personOwnerId: event.personId } : {}) } };
}
