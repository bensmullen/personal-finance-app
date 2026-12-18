import type { AccountingTransaction } from "../../../../accounting/index.js";
import type { AppliedPayrollHealthWageBase, D2SettlementSourceContext, HouseholdBankEventContext } from "../../../../state/index.js";
import type { Instant } from "../../../../time/index.js";
import type { Money } from "../../../../values/index.js";
import type { FsaIdentity, FsaPriorCarryover } from "../../health/fsa/index.js";
import type { FsaOriginalContribution, FsaOriginalPaycheck } from "../../health/fsa/payrollBinding/index.js";

export interface FsaEventReference {
  readonly version: "fsa-restricted-original/v1" | "fsa-restricted-original/v2";
  readonly publisherId: string;
  readonly scope: FsaIdentity;
  readonly eventId: string;
  readonly digest: string;
}

export interface FsaEventContext extends D2SettlementSourceContext {
  readonly runId: string;
  readonly eventAt: Instant;
}

export interface FsaRestrictedBalance {
  readonly employeeElection: Money;
  readonly employerElection: Money;
  readonly employeeFunded: Money;
  readonly employerFunded: Money;
  readonly currentRemaining: Money;
  readonly priorRemaining: Money;
}

export type FsaRestrictedEffect =
  | { readonly kind: "open"; readonly transferId: string | null }
  | { readonly kind: "employee" | "employer"; readonly contributionId: string; readonly amount: Money;
      readonly postingRef: string; readonly aliases: readonly string[] }
  | { readonly kind: "reimbursement"; readonly receiptId: string; readonly medicalProofId: string;
      readonly medicalReceiptId: string; readonly expensePaymentId: string; readonly settlementId: string; readonly claimId: string;
      readonly requestDigest: string;
      readonly current: Money; readonly prior: Money; readonly aliases: readonly string[] }
  | { readonly kind: "close"; readonly forfeiture: Money; readonly transfer: Omit<FsaPriorCarryover, "consumedProofIds"> | null };

export interface FsaRestrictedProof {
  readonly version: "fsa-restricted-proof/v1";
  readonly reference: FsaEventReference;
  readonly context: FsaEventContext;
  readonly predecessor: string | null;
  readonly ordinal: number;
  readonly planDigest: string;
  readonly balance: FsaRestrictedBalance;
  readonly effect: FsaRestrictedEffect;
}

export interface QualifiedFsaPayroll {
  readonly original: AccountingTransaction;
  readonly final: AccountingTransaction;
  readonly employerId: string;
  readonly employmentId: string;
  readonly incomeId: string;
  readonly occurrenceId: string;
  readonly bankAccountId: string;
  readonly bankOwnerId: string;
  readonly amount: Money;
  readonly wageBases: readonly AppliedPayrollHealthWageBase[];
  readonly wageBaseFacts: FsaOriginalContribution["wageBases"]["facts"];
  readonly withholding: FsaOriginalPaycheck["withholding"];
  readonly contributions: FsaOriginalPaycheck["contributions"];
}

export interface QualifiedFsaPendingClaim {
  readonly medicalProofId: string;
  readonly medicalReceiptId: string;
  readonly expensePaymentId: string | null;
  readonly claimId: string;
  readonly adjudicatedAt: string;
  readonly approvalDigest: string;
  readonly current: Money;
  readonly prior: Money;
}

export interface QualifiedFsaEvent {
  /** The independent publisher commits the complete preceding event prefix.
   * A null predecessor denotes an empty source history. */
  readonly compactHistory?: {
    readonly catalogId: string;
    readonly catalogDigest: string;
    readonly predecessor: { readonly eventId: string; readonly digest: string; readonly ordinal: number } | null;
    readonly mode: "append" | "terminal";
    readonly election?: { readonly id: string; readonly ownerDigest: string };
    readonly rows: readonly { readonly id: string; readonly digest: string }[];
    readonly successorRows?: readonly { readonly id: string; readonly digest: string }[];
  };
  readonly planDigest: string;
  readonly legacyPlanDigest?: string;
  readonly effect: FsaRestrictedEffect;
  readonly baseline: FsaRestrictedBalance;
  readonly openingTransfer: FsaPriorCarryover | null;
  readonly postedFunding: readonly { readonly contributionId: string; readonly postingRef: string; readonly amount: Money }[];
  readonly settledClaims: readonly { readonly medicalProofId: string; readonly settlementId: string; readonly amount: Money;
    readonly current: Money; readonly prior: Money }[];
  readonly paidOriginals: readonly { readonly expensePaymentId: string; readonly receiptId: string; readonly memberId: string;
    readonly payeeId: string; readonly paidAt: string; readonly amount: Money }[];
  readonly paidTimes?: readonly { readonly expensePaymentId: string; readonly occurredAt: Instant }[];
  readonly payroll?: QualifiedFsaPayroll;
  readonly reservations?: { readonly current: Money; readonly prior: Money };
  readonly pendingClaims: readonly QualifiedFsaPendingClaim[];
  readonly adjudicatedAt?: string;
  readonly approvalDigest?: string;
  readonly successor?: {
    readonly planDigest: string;
    readonly postedFunding: QualifiedFsaEvent["postedFunding"];
    readonly settledClaims: QualifiedFsaEvent["settledClaims"];
    readonly paidOriginals: QualifiedFsaEvent["paidOriginals"];
    readonly paidTimes: NonNullable<QualifiedFsaEvent["paidTimes"]>;
    readonly reservations: NonNullable<QualifiedFsaEvent["reservations"]>;
    readonly pendingClaims: QualifiedFsaEvent["pendingClaims"];
  };
}

export type QualifyFsaEvent = (reference: FsaEventReference, context: FsaEventContext,
  payrollContext?: HouseholdBankEventContext) => QualifiedFsaEvent;
