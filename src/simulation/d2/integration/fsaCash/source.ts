import { accountingTransactionId, createAccountingLeg, createAccountingTransaction, type AccountId } from "../../../../accounting/index.js";
import { domainId } from "../../../../identity/index.js";
import { FsaCashIncomplete } from "../healthShared/fsaCashAuthority.js";
import { calculationTraceId, calculationTraceRef } from "../../../../lineage/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { claimId, recognitionId, settlementId } from "../../../../semantics/identity.js";
import { d2SettlementSourceFingerprint, qualifyFsaRestrictedEvent, registerD2SettlementSourceAuthority, registerHouseholdEconomicOriginalAuthority,
  type D2FsaSettlementReceipt, type D2FsaSourceBinding, type D2SettlementSourceContext,
  type D2SourceQualification, type D2PostingRegistration, type HouseholdBankEventContext,
  type HouseholdEconomicWitness, type NativeHouseholdPostingAttachment } from "../../../../state/index.js";
import { qualifyHouseholdBankRoute } from "../householdBank/index.js";
import { instant, type Instant } from "../../../../time/index.js";
import { Money, USD } from "../../../../values/index.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../run.js";
import { evaluateFsa, type FsaIdentity, type FsaRequest, type FsaSource } from "../../health/fsa/index.js";
import { bindFsaYearChain, type FsaYearChainRequest } from "../../health/fsa/yearChain/index.js";
import type { FsaEventContext, FsaEventReference } from "../healthShared/contracts.js";

export interface FsaCashStamp { readonly publishedAt: Instant; readonly knownAt: Instant }
export interface FsaCashOrder { readonly sequenceId: string; readonly position: number }
export interface FsaMedicalServiceReference {
  readonly issuerId: string;
  readonly invoiceId: string;
  readonly revision: string;
  readonly digest: string;
}
export interface FsaMedicalServiceOriginal extends FsaCashStamp {
  readonly kind: "rendered_medical_service";
  readonly issuerId: string;
  readonly invoiceId: string;
  readonly revision: string;
  readonly memberId: string;
  readonly payeeId: string;
  readonly receiptId: string;
  readonly paymentId: string;
  readonly incurredAt: Instant;
  readonly amount: Money;
}
/** Independently confirmed actual medical payment, available before any plan deposit. */
export interface FsaCashOriginal extends FsaIdentity, FsaCashStamp {
  readonly proofId: string;
  readonly memberId: string;
  readonly payeeId: string;
  readonly medicalReceiptId: string;
  readonly expensePaymentId: string;
  readonly approvalId: string;
  readonly bankAccountId: AccountId;
  readonly incurredAt: Instant;
  readonly paidAt: Instant;
  readonly amount: Money;
  readonly bankCashBefore: Money;
  readonly medicalService?: FsaMedicalServiceReference;
  readonly executionOrder?: FsaCashOrder;
}
/** A real confirmed BANK deposit; documentary reimbursement.status is insufficient. */
export interface FsaCashDeposit extends FsaCashStamp {
  readonly status: "posted" | "pending" | "declined";
  readonly sourceApprovalId: string;
  readonly paymentApprovalId: string;
  readonly authorizationId: string;
  readonly paymentId: string;
  readonly entitlementConsumptionId: string;
  readonly bankAccountId: AccountId;
  readonly ownerId: string;
  readonly householdId: string;
  readonly settledAt: Instant;
  readonly amount: Money;
  readonly bankCashBefore: Money;
  readonly executionOrder?: FsaCashOrder;
}
export interface FsaCashSource {
  readonly sourceId: string;
  readonly version: string;
  readonly request: FsaRequest;
  readonly original: FsaCashOriginal;
  readonly deposit: FsaCashDeposit;
  /** Exact source-owner publication/availability for EVERY raw evidence record. */
  readonly provenance: readonly (FsaCashStamp & { readonly evidence: FsaSource })[];
  readonly yearChain?: FsaYearChainRequest;
  readonly restricted?: { readonly reference: FsaEventReference; readonly context: FsaEventContext };
  readonly householdBank?: {
    readonly bankPublisherId: string;
    readonly bankSourceId: string;
    readonly originalContext: HouseholdBankEventContext;
    readonly settlementContext?: HouseholdBankEventContext;
  };
}
/** expectedSource is a versioned full-content fingerprint, never an original
 * document or publisher authentication. Only the v1 restore path accepts the
 * historical complete serialization, after fresh independent source agreement. */
export interface FsaCashReference { readonly sourceId: string; readonly expectedSource: string }
export type FsaCashSourceFormat = "v1" | "v2";
export interface FsaCashSourceProvider {
  /** Lookup raw independently owned facts. The caller's receipt is never supplied. */
  readonly lookup: (sourceId: string) => FsaCashSource | undefined;
  /** Native publishers can select the active revision at the exact query cutoff. */
  readonly lookupAt?: (sourceId: string, context: D2SettlementSourceContext) => FsaCashSource | undefined;
}
export { FsaCashIncomplete, type FsaCashIncompleteReason } from "../healthShared/fsaCashAuthority.js";
export const same = (a: unknown, b: unknown): boolean => canonicalSerialize(a) === canonicalSerialize(b);
export const fsaCashSourceFingerprint = (source: FsaCashSource): string =>
  `fsa-cash-source/v2:sha256:${sha256(canonicalSerialize(source))}`;
const fingerprintPattern = /^fsa-cash-source\/v2:sha256:[a-f0-9]{64}$/;
const sourceVersion = (source: FsaCashSource, format: FsaCashSourceFormat): string => canonicalSerialize({
  version: source.version, inputs: format === "v1" ? canonicalSerialize(source) : fsaCashSourceFingerprint(source),
});
const reject = (detail: string): never => { throw new FsaCashIncomplete("source_not_qualified", detail); };
const text = (s: string): boolean => typeof s === "string" && s.trim().length > 0;
const exact = (m: Money): boolean => m instanceof Money && m.currency.equals(USD) && !m.isNegative() && m.amount.fitsScale(2);
let provider: FsaCashSourceProvider | undefined;
type FsaMedicalServiceReader = (invoiceId: string, context: D2SettlementSourceContext) => FsaMedicalServiceOriginal | undefined;
const medicalServiceIssuers = new Map<string, FsaMedicalServiceReader>();
export function registerFsaMedicalServiceIssuer(issuerId: string, read: FsaMedicalServiceReader): void {
  if (!text(issuerId) || medicalServiceIssuers.has(issuerId)) throw new Error("FSA_MEDICAL_SERVICE_ISSUER_INVALID");
  medicalServiceIssuers.set(issuerId, read);
}
export const fsaMedicalServiceDigest = (invoice: FsaMedicalServiceOriginal): string => `sha256:${sha256(canonicalSerialize(invoice))}`;

/** Composition-root registration once per process, including independent restore. */
export function registerFsaCashSourceProvider(owner: FsaCashSourceProvider, nativePublisherId?: string): void {
  if (provider) throw new Error("FSA_CASH_SOURCE_PROVIDER_DUPLICATE");
  registerD2SettlementSourceAuthority("fsa_paid_reimbursement", {
    qualify: (binding, context) => {
      if (binding.kind !== "fsa_paid_reimbursement") return { status: "incomplete", reason: "source_not_qualified" };
      try {
        const source = readFsaCashSource(binding.sourceId, undefined, "v2", context);
        // Never decode the archived inline v1 evidence as a source. Reconstruct
        // BOTH versions from the independently registered publisher; select v1
        // only on exact agreement with its historical full-source binding.
        const format = binding.sourceVersion === sourceVersion(source, "v2") ? "v2"
          : binding.sourceVersion === sourceVersion(source, "v1") ? "v1" : undefined;
        if (format === undefined) return { status: "incomplete", reason: "source_not_qualified" };
        const receipt = qualifyFsaCashSource(source, context, format);
        return same(binding, receipt.source) ? { status: "qualified", receipt }
          : { status: "incomplete", reason: "source_not_qualified" };
      } catch (error) {
        if (error instanceof FsaCashIncomplete) return { status: "incomplete", reason: error.reason };
        throw error;
      }
    },
  });
  if (nativePublisherId !== undefined) {
    registerHouseholdEconomicOriginalAuthority("fsa", nativePublisherId, { qualify: (ref, context) => {
      try {
        const source = readFsaCashSource(ref.sourceId, undefined, "v2", context);
        const role = context.direction === "debit" ? "original" : "settlement";
        const expected = nativeWitness(source, role);
        if (!source.householdBank || !same(expected.original, ref)) return undefined;
        const historical = role === "original" ? source.householdBank.originalContext : source.householdBank.settlementContext;
        if (!historical || !same(historical, { ...context, asOf: historical.asOf, dataCutoff: historical.dataCutoff }))
          return undefined;
        const receipt = role === "settlement" ? qualifyFsaCashSource(source, context) : undefined;
        if (role === "original") qualifyFsaCashOriginal(source, context);
        const transaction = receipt?.paymentTransaction ?? originalTransaction(source);
        const { planId, planYearId, memberId, payeeId, medicalReceiptId, expensePaymentId } = source.original;
        if (context.eventId !== transaction.id || context.eventAt !== transaction.date ||
            context.personId !== source.original.personId || context.householdId !== source.original.householdId ||
            context.bankAccountId !== source.original.bankAccountId) return undefined;
        return { witness: expected, context, transaction, requiredFamilies: ["fsa"],
          nativeSource: { kind: "fsa_paid_reimbursement", planId, planYearId, memberId, payeeId, medicalReceiptId, expensePaymentId } };
      } catch { return undefined; }
    } });
  }
  fsaNativePublisherId = nativePublisherId;
  provider = Object.freeze({ lookup: owner.lookup.bind(owner),
    ...(owner.lookupAt === undefined ? {} : { lookupAt: owner.lookupAt.bind(owner) }) });
}
let fsaNativePublisherId: string | undefined;
export function readFsaCashSource(sourceId: string, expectedSource?: string, format: FsaCashSourceFormat = "v2",
  context?: D2SettlementSourceContext): FsaCashSource {
  if (!text(sourceId) || (expectedSource !== undefined && (typeof expectedSource !== "string"
    || format === "v2" && !fingerprintPattern.test(expectedSource))))
    reject("Invalid source reference fingerprint version or format");
  let value = provider?.lookup(sourceId);
  if (context && value && (value.householdBank || value.restricted) && provider?.lookupAt) {
    const native = value.householdBank !== undefined, restricted = value.restricted !== undefined;
    value = provider.lookupAt(sourceId, Object.freeze({ asOf: context.asOf, dataCutoff: context.dataCutoff }));
    if (value && (native !== (value.householdBank !== undefined) || restricted !== (value.restricted !== undefined)))
      reject("An FSA source cannot switch its BANK or restricted-history contract");
  }
  if (!value) throw new FsaCashIncomplete("source_unavailable", sourceId);
  const source = immutableConfiguration(value);
  if (source.sourceId !== sourceId || !text(source.version)
    || (expectedSource !== undefined && (format === "v1" ? canonicalSerialize(source) : fsaCashSourceFingerprint(source)) !== expectedSource))
    reject("Source identity/version or pinned raw facts changed");
  return source;
}
function stamp(s: FsaCashStamp, at: Instant, context: D2SettlementSourceContext): void {
  try { [s.publishedAt, s.knownAt, at, context.asOf, context.dataCutoff].forEach(instant); }
  catch { reject("Source owner must provide exact publication and availability instants"); }
  if (s.publishedAt > s.knownAt || s.knownAt > at || s.knownAt > context.dataCutoff || s.publishedAt > context.asOf)
    reject("Source was unavailable at the event or run cutoff");
}
function order(o: FsaCashOrder | undefined): void {
  if (o && (!text(o.sequenceId) || !Number.isSafeInteger(o.position) || o.position < 0)) reject("Invalid authenticated sequence");
}
export function qualifyFsaMedicalService(original: FsaCashOriginal, context: D2SettlementSourceContext): FsaMedicalServiceOriginal {
  const pin = original.medicalService ?? reject("An independent rendered medical service invoice is required");
  const invoice = immutableConfiguration(medicalServiceIssuers.get(pin.issuerId)?.(pin.invoiceId,
    Object.freeze({ asOf: context.asOf, dataCutoff: context.dataCutoff }))) ?? reject("Medical service invoice unavailable");
  stamp(invoice, original.paidAt, context);
  if (invoice.kind !== "rendered_medical_service" || ![pin.issuerId, pin.invoiceId, pin.revision].every(text)
    || invoice.issuerId !== pin.issuerId || invoice.invoiceId !== pin.invoiceId || invoice.revision !== pin.revision
    || invoice.issuerId !== original.payeeId || invoice.payeeId !== original.payeeId || invoice.memberId !== original.memberId
    || invoice.receiptId !== original.medicalReceiptId || invoice.paymentId !== original.expensePaymentId
    || invoice.incurredAt !== original.incurredAt || invoice.publishedAt < invoice.incurredAt
    || !exact(invoice.amount) || !invoice.amount.equals(original.amount) || fsaMedicalServiceDigest(invoice) !== pin.digest)
    reject("Medical service invoice differs from the selected original payment");
  return invoice;
}
const key = (s: FsaCashSource) => `fsa-cash:${encodeURIComponent(s.sourceId)}`;
export const originalOperationId = (s: FsaCashSource) => `${key(s)}:original`;
export const depositOperationId = (s: FsaCashSource) => `${key(s)}:deposit`;
function nativeWitness(s: FsaCashSource, role: "original" | "settlement"): HouseholdEconomicWitness {
  const publisherId = fsaNativePublisherId ?? reject("Native FSA publisher unavailable");
  const o = s.original;
  const claim = s.request.receipts.find(row => row.receiptId === o.medicalReceiptId && row.proofId === o.proofId)
    ?? reject("Native FSA original claim unavailable");
  const { decision: _decision, reimbursement: _reimbursement, ...paid } = claim;
  const plan = s.request.plan;
  const originalEvidence = [claim.evidence, claim.destination?.evidence, plan.planEvidence,
    ...plan.members.filter(member => member.memberId === o.memberId).map(member => member.evidence)];
  const originalFacts = { original: o, paid, plan, context: s.householdBank?.originalContext,
    provenance: s.provenance.filter(row => originalEvidence.some(evidence => evidence && same(evidence, row.evidence))) };
  const digest = `sha256:${sha256(canonicalSerialize(role === "original" ? originalFacts : s))}`;
  const person = domainId("person", o.personId);
  return {
    original: { version: "household-economic-original/v1", family: "fsa", publisherId, sourceId: s.sourceId,
      revisionId: role === "original" ? o.approvalId : s.version, digest },
    source: { kind: "organization", id: o.planId },
    payer: role === "original" ? { kind: "person", id: person } : { kind: "organization", id: o.planId },
    beneficiary: person,
  };
}
function nativeAttachment(s: FsaCashSource, role: "original" | "settlement"): NativeHouseholdPostingAttachment {
  const bank = s.householdBank ?? reject("Native FSA BANK route unavailable");
  const context = (role === "original" ? bank.originalContext : bank.settlementContext)
    ?? reject("Native FSA historical event context unavailable");
  const id = accountingTransactionId(role === "original" ? originalOperationId(s) : depositOperationId(s));
  const o = s.original;
  if (context.eventId !== id || context.eventAt !== (role === "original" ? o.paidAt : s.deposit.settledAt) ||
      context.direction !== (role === "original" ? "debit" : "credit") || context.householdId !== o.householdId ||
      context.personId !== o.personId || context.bankAccountId !== o.bankAccountId)
    reject("Native FSA context differs from the actual paid or settled event");
  const route = qualifyHouseholdBankRoute(bank.bankPublisherId, bank.bankSourceId, context);
  if (route.personOwnerId !== undefined) reject("Native FSA requires Household-owned BANK");
  return { version: "native-household-posting/v1", family: "fsa", cashRole: "bank",
    transactionId: id, context, route, originals: [nativeWitness(s, role)] };
}
export function originalRegistration(s: FsaCashSource): D2PostingRegistration {
  const o = s.original;
  return { role: "original", kind: "fsa_paid_reimbursement", operationId: originalOperationId(s),
    householdId: domainId("household", o.householdId), personId: domainId("person", o.personId), bankAccountId: o.bankAccountId,
    planId: o.planId, planYearId: o.planYearId, memberId: o.memberId, payeeId: o.payeeId,
    medicalReceiptId: o.medicalReceiptId, expensePaymentId: o.expensePaymentId,
    ...(s.householdBank === undefined ? {} : { nativeHousehold: nativeAttachment(s, "original") }) };
}
export function originalTransaction(s: FsaCashSource) {
  const o = s.original, traceRefs = [calculationTraceRef(calculationTraceId(o.approvalId))];
  return createAccountingTransaction({ id: accountingTransactionId(originalOperationId(s)), type: "fsa_medical_expense_payment",
    date: o.paidAt, traceRefs, legs: [createAccountingLeg({ type: "expense", posting: "debit", amount: o.amount }),
      createAccountingLeg({ type: "cash", posting: "credit", accountId: o.bankAccountId, amount: o.amount, cashFlowClass: "operating" })] });
}
export function qualifyFsaCashOriginal(s: FsaCashSource, context: D2SettlementSourceContext): void {
  const o = s.original;
  if (s.restricted?.reference.version === "fsa-restricted-original/v2" &&
      (s.yearChain || s.request.priorCarryover || s.request.payroll.length || s.request.receipts.length !== 1))
    reject("Compact FSA cash requires the independent current claim original without an unsupported adjacent-year transfer");
  stamp(o, o.paidAt, context); instant(o.incurredAt); order(o.executionOrder);
  // A purported actually-paid bank confirmation cannot be published before
  // the cash event itself. Earlier plan/medical eligibility facts may exist,
  // but they are not independent evidence that BANK has already paid.
  if (o.publishedAt < o.paidAt || o.knownAt < o.paidAt)
    reject("Independent actual medical BANK payment confirmation predates its event");
  if (o.medicalService !== undefined) qualifyFsaMedicalService(o, context);
  if (![o.householdId, o.personId, o.employerId, o.planId, o.planYearId, o.memberId, o.payeeId,
    o.medicalReceiptId, o.proofId, o.expensePaymentId, o.approvalId, o.bankAccountId].every(text)
    || o.incurredAt > o.paidAt || !exact(o.amount) || !o.amount.isPositive() || !exact(o.bankCashBefore))
    reject("Missing independently approved actual medical payment");
  // The original BANK debit is an actual medical payment, independent of any
  // later FSA reimbursement. It must nonetheless be sourced as PAID at this
  // event: a bare original confirmation cannot overrule contradictory raw
  // payment, member, payee or destination evidence.
  const raw = s.request, plan = raw.plan;
  const claims = raw.receipts.filter(r => r.proofId === o.proofId && r.receiptId === o.medicalReceiptId);
  if (claims.length !== 1) reject("Exactly one source-owned original medical payment required");
  const r = claims[0]!;
  // Model these as non-null independently to keep strict TS flow analysis
  // intact through the later composite predicate and source-evidence loop.
  const destination = r.destination ?? reject("Original medical expense needs an owned destination");
  const receiptEvidence = r.evidence ?? reject("Original medical payment needs receipt evidence");
  const planEvidence = plan.planEvidence ?? reject("Original medical payment needs plan evidence");
  const graceEnd = plan.yearEnd?.kind === "grace_period" ? plan.yearEnd.incurredEndExclusive : null;
  // A verified grace period can admit a prior-plan medical expense after the
  // nominal year ends, but cannot silently extend a shorter member enrollment.
  const incurredCovered = (span: { readonly start: string; readonly endExclusive: string }) =>
    span.start <= r.incurredAt && (r.incurredAt < span.endExclusive
      || (graceEnd !== null && span.endExclusive === plan.period.endExclusive && r.incurredAt < graceEnd));
  const fields = ["householdId", "personId", "employerId", "planId", "planYearId"] as const;
  if (fields.some(field => plan[field] !== o[field] || r[field] !== o[field])
    || r.memberId !== o.memberId || r.payeeId !== o.payeeId
    || r.incurredAt !== o.incurredAt.slice(0, 10)
    || r.payment.status !== "paid" || r.payment.paidAt !== o.paidAt.slice(0, 10)
    || r.payment.paymentRef !== o.expensePaymentId || !r.payment.amount.equals(o.amount)
    || !r.incurredAmount.equals(o.amount)
    || destination.accountId !== o.bankAccountId || destination.ownerId !== (s.householdBank ? o.householdId : o.personId)
    || !!destination.householdBank !== !!s.householdBank
    || destination.householdId !== o.householdId
    || ![plan.period, plan.coverage].every(incurredCovered))
    reject("Original BANK debit requires matching, source-owned PAID medical expense");
  const members = plan.members.filter(m => m.memberId === o.memberId && incurredCovered(m.coverage));
  if (members.length !== 1) reject("Original medical member and coverage must match sourced plan");
  // Only evidence needed to establish the original payment must be available at
  // its date. A future adjudication or deposit is never required or invented.
  for (const e of [planEvidence, members[0]!.evidence, receiptEvidence, destination.evidence]) {
    const matches = s.provenance.filter(p => same(p.evidence, e));
    if (matches.length !== 1) reject("Actual payment evidence must have exactly one independent source timestamp");
    stamp(matches[0]!, o.paidAt, context);
    if (matches[0]!.knownAt.slice(0, 10) < e.asOf)
      reject("Original payment evidence predates its source as-of");
  }
  originalRegistration(s);
}
/** Re-evaluate the independently published raw history or the bounded compact
 * current claim, whose committed predecessor is checked by the state writer. */
export function qualifyFsaCashSource(s: FsaCashSource, context: D2SettlementSourceContext, format: FsaCashSourceFormat = "v2"): D2FsaSettlementReceipt {
  try { return deriveReceipt(s, context, format); }
  catch (error) {
    if (error instanceof FsaCashIncomplete) throw error;
    return reject(error instanceof Error ? error.message : "Malformed raw FSA source");
  }
}
function deriveReceipt(s: FsaCashSource, context: D2SettlementSourceContext, format: FsaCashSourceFormat): D2FsaSettlementReceipt {
  qualifyFsaCashOriginal(s, context);
  const { request: raw, original: o, deposit: d } = s;
  stamp(d, d.settledAt, context); order(d.executionOrder);
  // A bank posting cannot be independently confirmed before it occurred.
  // Prior plan approval may exist, but it is not posted BANK evidence.
  if (d.status === "posted" && (d.publishedAt < d.settledAt || d.knownAt < d.settledAt))
    reject("Confirmed BANK deposit evidence cannot predate actual settlement");
  const evidence: FsaSource[] = [];
  const visit = (v: unknown): void => {
    if (!v || typeof v !== "object" || v instanceof Money) return;
    if ("ruleSnapshotId" in v && "sourcePublication" in v) evidence.push(v as FsaSource);
    else Object.values(v).forEach(visit);
  };
  visit(raw); if (s.yearChain) visit(s.yearChain);
  const publications = new Map<string, FsaCashSource["provenance"][number][]>();
  for (const publication of s.provenance) {
    const key = canonicalSerialize(publication.evidence);
    const rows = publications.get(key) ?? [];
    rows.push(publication);
    publications.set(key, rows);
  }
  for (const e of evidence) {
    const matches = publications.get(canonicalSerialize(e)) ?? [];
    if (matches.length !== 1) reject("Every raw source needs one exact independent publication/availability record");
    stamp(matches[0]!, d.settledAt, context);
    if (matches[0]!.knownAt.slice(0, 10) < e.asOf) reject("Evidence predates its source as-of");
  }
  const restricted = s.restricted;
  if (restricted && (format !== "v2" || restricted.context.eventAt !== d.settledAt ||
      restricted.reference.scope.employerId !== o.employerId)) reject("Restricted FSA attachment differs from the actual deposit");
  const requestDigest = restricted === undefined ? undefined : sha256(canonicalSerialize(raw));
  if (restricted?.reference.version === "fsa-restricted-original/v2") {
    const event = qualifyFsaRestrictedEvent(restricted.reference, { ...restricted.context,
      asOf: context.asOf, dataCutoff: context.dataCutoff });
    if (event.compactHistory?.mode !== "append" || event.effect.kind !== "reimbursement" ||
        event.effect.requestDigest !== requestDigest || event.effect.medicalProofId !== o.proofId ||
        event.effect.medicalReceiptId !== o.medicalReceiptId || event.effect.expensePaymentId !== o.expensePaymentId ||
        event.paidTimes?.[0]?.occurredAt !== o.paidAt)
      reject("Compact FSA cash original differs from its independently published event");
  }
  if (raw.priorCarryover && !restricted) reject("No authenticated applied carryover port");
  if (s.yearChain) {
    const chain = bindFsaYearChain(s.yearChain);
    if (!chain.appliedCarryover.isZero() || (!same(raw, s.yearChain.prior) && !same(raw, s.yearChain.successor)))
      reject("Year-chain does not bind this raw request");
  }
  const evaluation = evaluateFsa(raw);
  const r = raw.receipts.find(r => r.proofId === o.proofId && r.receiptId === o.medicalReceiptId);
  const c = evaluation.claims.find(c => c.proofId === o.proofId && c.receiptId === o.medicalReceiptId)
    ?? reject("Qualified FSA claim evidence required");
  const h = r?.reimbursement;
  if (!r || !h || h.status !== "settled")
    throw new FsaCashIncomplete("source_not_qualified", "Settled reimbursement evidence required");
  if (evaluation.entitlementCoverage !== "complete" || !r || !c || raw.receipts.filter(r => r.proofId === o.proofId).length !== 1
    || !h || h.status !== "settled" || !h.settlementId || !h.settledAt || r.payment.status !== "paid" || !r.decision
    || d.status !== "posted" || raw.evaluatedAt !== d.settledAt.slice(0, 10)
    || h.settledAt !== d.settledAt.slice(0, 10) || o.paidAt > d.settledAt
    || r.payment.paidAt !== o.paidAt.slice(0, 10) || r.incurredAt !== o.incurredAt.slice(0, 10)
    || r.payment.paymentRef !== o.expensePaymentId || !r.payment.amount.equals(o.amount)
    || !r.incurredAmount.equals(o.amount) || !r.decision.eligibleAmount.equals(o.amount)
    || !c.grossAmount.equals(d.amount) || !h.approvedAmount.equals(d.amount)
    || !c.restrictedEntitlementDelta.equals(d.amount.negated()) || !exact(d.amount) || !d.amount.isPositive()
    || !exact(d.bankCashBefore) || c.allocations.some(a => a.planYearId !== o.planYearId &&
      (!restricted || a.planYearId !== raw.priorCarryover?.from.planYearId))
    || [raw.plan, r].some(p => ["householdId", "personId", "employerId", "planId", "planYearId"].some(k =>
      p[k as keyof FsaIdentity] !== o[k as keyof FsaIdentity]))
    || r.memberId !== o.memberId || r.payeeId !== o.payeeId || c.destinationAccountId !== o.bankAccountId
    || d.bankAccountId !== o.bankAccountId || d.ownerId !== (s.householdBank ? o.householdId : o.personId) || d.householdId !== o.householdId
    || ![d.sourceApprovalId, d.paymentApprovalId, d.authorizationId, d.paymentId, d.entitlementConsumptionId].every(text))
    reject("Owner eligibility, proof, paid expense, exact plan allocation and actual approved BANK deposit must agree");
  const stamps = [o, d, ...s.provenance];
  stamps.forEach(p => stamp(p, d.settledAt, context));
  const latest = (field: "publishedAt" | "knownAt") => stamps.reduce((a, p) => a > p[field] ? a : p[field], stamps[0]![field]);
  const source: D2FsaSourceBinding = { kind: "fsa_paid_reimbursement", sourceId: s.sourceId,
    sourceVersion: sourceVersion(s, format),
    // Full-content change detection, never authentication of the publisher.
    ruleVersion: c.ruleSnapshotId, publishedAt: latest("publishedAt"), knownAt: latest("knownAt"),
    householdId: domainId("household", o.householdId), personId: domainId("person", o.personId),
    sourceApprovalId: d.sourceApprovalId, paymentApprovalId: d.paymentApprovalId,
    planId: o.planId, planYearId: o.planYearId, memberId: o.memberId, payeeId: o.payeeId,
    medicalReceiptId: o.medicalReceiptId, expensePaymentId: o.expensePaymentId, incurredAt: o.incurredAt,
    entitlementConsumptionId: d.entitlementConsumptionId, ...(d.executionOrder ? { executionOrder: d.executionOrder } : {}) };
  const traceIds = [...new Set([...c.traceRefs, o.approvalId, d.sourceApprovalId, d.paymentApprovalId])].map(calculationTraceId);
  return immutableConfiguration<D2FsaSettlementReceipt>({
    schemaVersion: restricted ? "d2-shared/settlement-receipt/v3" : s.householdBank === undefined
      ? "d2-shared/settlement-receipt/v1" : "d2-shared/settlement-receipt/v2",
    ...(restricted === undefined ? {} : { restrictedEvent: restricted.reference, restrictedContext: restricted.context,
      restrictedRequestDigest: requestDigest! }),
    ...(s.householdBank === undefined ? {} : { nativeHousehold: {
      original: nativeAttachment(s, "original"), settlement: nativeAttachment(s, "settlement"),
    } }),
    kind: source.kind,
    id: `${key(s)}:receipt`, operationId: depositOperationId(s), authorizationId: d.authorizationId,
    claimId: claimId(c.claimId), paymentId: d.paymentId, recognitionId: recognitionId(`${key(s)}:recognition`),
    settlementId: settlementId(h.settlementId ?? reject("Settled plan reimbursement ID required")), effectiveAt: d.settledAt, bankAccountId: o.bankAccountId,
    // Shared receipt convention is pre-original; the source independently confirms the later actual opening.
    bankCashBefore: d.bankCashBefore.plus(o.amount), amount: d.amount, eligibleExpense: o.amount, entitlementConsumed: d.amount,
    source, sourceEvidenceFingerprint: d2SettlementSourceFingerprint(source), traceIds, originalTransaction: originalTransaction(s),
    paymentTransaction: createAccountingTransaction({ id: accountingTransactionId(depositOperationId(s)), type: "fsa_expense_reimbursement",
      date: d.settledAt, traceRefs: traceIds.map(id => calculationTraceRef(id)), legs: [
        createAccountingLeg({ type: "cash", posting: "debit", amount: d.amount, accountId: o.bankAccountId, cashFlowClass: "operating" }),
        createAccountingLeg({ type: "expense", posting: "credit", amount: d.amount })] }) });
}
