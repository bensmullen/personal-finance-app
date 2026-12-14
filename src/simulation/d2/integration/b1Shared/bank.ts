import type { HouseholdBankEventContext, HouseholdBankRoutePin } from "../../../../state/index.js";
import { Money, USD } from "../../../../values/index.js";
import { observeFixedLoanOriginal } from "../fixedLoanOriginalBridge/observation.js";
import { canonicalSerialize } from "../../../run.js";
import { readConsumerDebtOriginal } from "./originals.js";
import { consumerDebtOriginalQuery, rejectConsumerDebtSource, type ConsumerDebtSourceBinding, type ConsumerDebtRunScope } from "./references.js";

export interface ConsumerDebtBankAuthorization {
  readonly authorizationId: string;
  readonly eventId: string;
  readonly direction: "credit" | "debit";
  readonly amount: Money;
}

export interface ConsumerDebtBankOriginal {
  readonly householdId: string;
  readonly personId: string;
  readonly accountId: string;
  readonly accountKind: "checking" | "savings";
  readonly accountOwnerId: string;
  readonly authorizations: readonly ConsumerDebtBankAuthorization[];
}

function bankDocument(value: unknown): value is ConsumerDebtBankOriginal {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<ConsumerDebtBankOriginal>;
  return (row.accountKind === "checking" || row.accountKind === "savings") && Array.isArray(row.authorizations) &&
    row.authorizations.every((entry: ConsumerDebtBankAuthorization) => typeof entry.authorizationId === "string" &&
      entry.authorizationId.length > 0 && typeof entry.eventId === "string" && entry.eventId.length > 0 &&
      (entry.direction === "credit" || entry.direction === "debit") && entry.amount instanceof Money &&
      entry.amount.currency.equals(USD) && entry.amount.amount.fitsScale(USD.minorUnitScale) && entry.amount.isPositive()) &&
    new Set(row.authorizations.map((entry: ConsumerDebtBankAuthorization) => entry.authorizationId)).size === row.authorizations.length &&
    new Set(row.authorizations.map((entry: ConsumerDebtBankAuthorization) => entry.eventId)).size === row.authorizations.length;
}

export function qualifyConsumerDebtBank(binding: ConsumerDebtSourceBinding, run: ConsumerDebtRunScope,
  event: HouseholdBankEventContext, amount: Money):
  | { readonly kind: "qualified"; readonly pin: HouseholdBankRoutePin; readonly inventoryDigest: string; readonly authorizationId: string }
  | { readonly kind: "debit_permission_denied"; readonly inventoryDigest: string; readonly accountKind?: "checking" | "savings" } {
  if (event.runId !== run.runId || event.asOf !== run.asOf || event.dataCutoff !== run.dataCutoff ||
      event.householdId !== binding.householdId || event.personId !== binding.personId || event.bankAccountId !== binding.bankAccountId)
    rejectConsumerDebtSource("BANK authorization query conflicts with the run or canonical parties");
  const query = consumerDebtOriginalQuery(binding, run, event.eventAt);
  const read = () => readConsumerDebtOriginal("bank", query, bankDocument);
  const result = read();
  const digest = (value: ReturnType<typeof read>) => value.status === "qualified" ? value.digest : "unavailable";
  observeFixedLoanOriginal("bank", canonicalSerialize(query), digest(result), () => digest(read()));
  if (result.status === "unavailable") return { kind: "debit_permission_denied", inventoryDigest: "unavailable" };
  const document = result.original;
  if (document.householdId !== binding.householdId || document.personId !== binding.personId ||
      document.accountId !== binding.bankAccountId || (document.accountOwnerId !== binding.householdId &&
      document.accountOwnerId !== binding.personId)) rejectConsumerDebtSource("BANK original conflicts with account ownership");
  const authorization = document.authorizations.find(row => row.eventId === event.eventId);
  if (authorization === undefined) return { kind: "debit_permission_denied", inventoryDigest: result.digest, accountKind: document.accountKind };
  if (!authorization.amount.equals(amount) || authorization.direction !== event.direction)
    rejectConsumerDebtSource("BANK original conflicts with the authorized direction or exact amount");
  return { kind: "qualified", authorizationId: authorization.authorizationId, inventoryDigest: result.digest,
    pin: { version: "household-bank-route/v1", accountKind: document.accountKind, publisherId: binding.bank.publisherId,
      sourceId: binding.bank.locator, revisionId: result.revision.revisionId, digest: result.digest,
      ...(document.accountOwnerId === event.personId ? { personOwnerId: event.personId } : {}) } };
}
