import type { AccountId } from "../../../../accounting/index.js";
import type { AuthoritativeState } from "../../../../state/index.js";
import { ValidationError } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import { Money } from "../../../../values/index.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { checkHouseholdBankDebitAdmission, type HouseholdBankEventContext } from "../householdBank/index.js";
import { qualifyFixedLoanOriginal, rejectFixedLoanOriginal, type FixedLoanOriginalReference, type FixedLoanPaymentOriginal } from "./source.js";
import { observeFixedLoanOriginal } from "./observation.js";
import { qualifyConsumerDebtBank } from "../b1Shared/bank.js";
import { markConsumerDebtWork, type HouseholdWorkDescriptor } from "../../../intraperiodScheduler.js";

/** Only this seam can produce a policy-sensitive denial for fixed-loan work. */
class FixedLoanDebitPermissionDenied extends ValidationError {
  constructor(readonly inventoryDigest: string) {
    super({ severity: "error", code: "FIXED_LOAN_DEBIT_PERMISSION_DENIED", entityType: "fixed_loan_original",
      message: "The current household BANK original does not authorize this member to debit the account" });
  }
}

export function fixedLoanDebitDenial(error: unknown): string | undefined {
  return error instanceof FixedLoanDebitPermissionDenied ? error.inventoryDigest : undefined;
}

export function qualifyFixedLoanBankDebit(
  payment: FixedLoanPaymentOriginal,
  context: Omit<HouseholdBankEventContext, "bankAccountId" | "direction"> & { readonly scenarioId: RunContext["scenarioId"] },
  accountKind: string,
  amount: Money,
  allocations: readonly { readonly accountId: AccountId; readonly amount: Money }[],
  reference?: FixedLoanOriginalReference,
) {
  const allocation = allocations[0];
  if (allocations.length !== 1 || allocation === undefined || allocation.accountId !== payment.bank.accountId ||
      !allocation.amount.equals(amount) || !amount.isPositive() || payment.eventAt !== context.eventAt)
    return rejectFixedLoanOriginal("Expected one actual BANK allocation matching the payment original");
  const { publisherId, sourceId } = payment.bank;
  const query = { ...context, bankAccountId: allocation.accountId, direction: "debit" as const };
  const read = () => readFixedLoanBankDebit(reference, payment, query, amount);
  const admission = read();
  const admittedKind = admission.kind === "qualified" ? admission.pin.accountKind : admission.accountKind;
  if (admittedKind !== undefined && admittedKind !== accountKind)
    return rejectFixedLoanOriginal("Actual BANK account kind differs from the original");
  const digest = ({ kind, inventoryDigest }: ReturnType<typeof read>) => `${kind}:${inventoryDigest}`;
  if (reference?.version !== "fixed-loan-original-reference/v2")
    observeFixedLoanOriginal("bank", canonicalSerialize({ publisherId, sourceId, query }),
      digest(admission), () => digest(read()), query.eventAt);
  if (admission.kind === "debit_permission_denied") throw new FixedLoanDebitPermissionDenied(admission.inventoryDigest);
  return admission;
}

export function readFixedLoanBankDebit(reference: FixedLoanOriginalReference | undefined, payment: FixedLoanPaymentOriginal,
  query: HouseholdBankEventContext & { readonly direction: "debit" }, actualAmount: Money) {
  if (reference?.version !== "fixed-loan-original-reference/v2")
    return checkHouseholdBankDebitAdmission(payment.bank.publisherId, payment.bank.sourceId, query);
  const extra = query.eventId.startsWith("liability-extra:");
  const amount = extra ? payment.extra?.authorizedAmount :
    payment.interestDue.plus(payment.principalDue);
  if (amount === undefined || actualAmount.compare(amount) > 0)
    rejectFixedLoanOriginal("Actual BANK debit exceeds matching issuer authorization");
  return qualifyConsumerDebtBank(reference.binding, reference.run, query, extra ? actualAmount : amount);
}

const selectedSequences = new WeakMap<HouseholdWorkDescriptor, () => void>();

/** Attach the BANK's explicit ordering to the actual prepared work identity. */
export function prepareFixedLoanBankSequence(reference: FixedLoanOriginalReference | undefined, descriptor: HouseholdWorkDescriptor,
  openingPrincipal: Money, context: RunContext): HouseholdWorkDescriptor {
  if (reference?.version !== "fixed-loan-original-reference/v2") return descriptor;
  const { binding, run } = reference;
  const eventAt = descriptor.sequencingInstant;
  const read = () => {
    const original = qualifyFixedLoanOriginal({ reference, runId: context.runId, scenarioId: context.scenarioId,
      asOf: context.asOf, dataCutoff: context.dataCutoff, eventAt });
    const payment = original.payment.original;
    let amount = payment.interestDue.plus(payment.principalDue);
    if (descriptor.operationClass === "liability_extra_principal") {
      const remaining = openingPrincipal.minus(payment.principalDue);
      const extra = payment.extra?.authorizedAmount;
      amount = extra && extra.compare(remaining) < 0 ? extra : remaining;
    }
    const admission = amount?.isPositive() ? qualifyConsumerDebtBank(binding, run, {
      runId: run.runId, asOf: run.asOf, dataCutoff: run.dataCutoff, eventId: descriptor.id, eventAt, direction: "debit",
      householdId: domainId("household", binding.householdId), personId: domainId("person", binding.personId),
      bankAccountId: domainId("account", binding.bankAccountId),
    }, amount) : undefined;
    return { issuerDigest: original.digest, admission };
  };
  const selected = read();
  const admission = selected.admission;
  const scheduled = markConsumerDebtWork(Object.freeze({ ...descriptor,
    dependsOn: Object.freeze([...new Set([...descriptor.dependsOn, ...(admission?.kind === "qualified" ? admission.dependsOn : [])])].sort()),
    resourceAccesses: admission?.kind === "qualified" ? descriptor.resourceAccesses : Object.freeze([]),
  }));
  const commitment = canonicalSerialize(selected);
  selectedSequences.set(scheduled, () => {
    if (canonicalSerialize(read()) !== commitment) rejectFixedLoanOriginal("Fixed-loan original or BANK sequence changed during scheduling");
  });
  return scheduled;
}

export function observeFixedLoanBankSequence(descriptor: HouseholdWorkDescriptor): void {
  selectedSequences.get(descriptor)?.();
}

/** An authenticated obligation can survive a denial of the separate debit. */
export function fixedLoanFundingBalances(state: AuthoritativeState, balances: Readonly<Record<string, Money>>,
  original: ReturnType<typeof qualifyFixedLoanOriginal> | undefined, eventId: string, amount: Money) {
  const reference = original?.contract.original.reference;
  if (reference?.version !== "fixed-loan-original-reference/v2" || !original || !amount.isPositive()) return { balances };
  const { run, binding } = reference;
  const payment = original.payment.original;
  const accountId = domainId("account", binding.bankAccountId);
  const account = state.accounts[accountId];
  if (!account) return rejectFixedLoanOriginal("Source-bound BANK is missing from the canonical state");
  try {
    qualifyFixedLoanBankDebit(payment, { runId: run.runId, scenarioId: run.scenarioId, asOf: run.asOf, dataCutoff: run.dataCutoff,
      eventAt: payment.eventAt, eventId, householdId: domainId("household", binding.householdId),
      personId: domainId("person", binding.personId) }, account.kind, amount, [{ accountId, amount }], reference);
    return { balances };
  } catch (error) {
    if (fixedLoanDebitDenial(error) === undefined) throw error;
    return { balances: { ...balances, [accountId]: Money.zero(amount.currency) }, debitDenied: true as const };
  }
}
