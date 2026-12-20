import { assertBalanced, createAccountingLeg, createAccountingTransaction, type AccountingTransaction } from "../../../../accounting/index.js";
import { ValidationError } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { registerFsaRestrictedAuthority, type AppliedPayrollHealthWageBase, type HouseholdBankEventContext } from "../../../../state/index.js";
import { civilDate, instant, type Instant } from "../../../../time/index.js";
import { Money, USD } from "../../../../values/index.js";
import { immutableConfiguration, isImmutableSourceCapture } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../run.js";
import { evaluateFsa, fsaScopeId, type FsaReceipt, type FsaRequest, type FsaSource } from "../../health/fsa/index.js";
import { observeFsaPaycheckSources, proposeFsaPayrollBindings, type FsaOriginalContribution, type FsaPayrollOriginals } from "../../health/fsa/payrollBinding/index.js";
import type { FsaYearChainBundle } from "../../health/fsa/yearChain/index.js";
import { qualifiedFsaCloseoutPaidTimes, qualifiedFsaCloseoutPin, requalifyFsaCloseout } from "../../health/fsa/yearChain/originalBinding/index.js";
import type { FsaEventContext, FsaEventReference, FsaRestrictedEffect, QualifiedFsaEvent } from "./contracts.js";

interface FsaEventStamp {
  readonly eventId: string;
  readonly revisionId: string;
  readonly status: "active" | "withdrawn";
  readonly effectiveAt: Instant;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
}

export type FsaRestrictedOriginal = FsaEventStamp & (
  | { readonly kind: "open"; readonly request: FsaRequest }
  | { readonly kind: "payroll"; readonly contributionId: string; readonly request: NonNullable<ReturnType<FsaPayrollOriginals["request"]>>;
      readonly contributions: readonly FsaOriginalContribution[];
      readonly journals: readonly { readonly ref: Parameters<FsaPayrollOriginals["journal"]>[0]; readonly transaction: AccountingTransaction }[];
      readonly final: AccountingTransaction | null; readonly wageBases: readonly AppliedPayrollHealthWageBase[] }
  | { readonly kind: "reimbursement"; readonly request: FsaRequest; readonly medicalProofId: string; readonly receiptId: string;
      readonly medicalReceiptId: string; readonly expensePaymentId: string }
  | { readonly kind: "close"; readonly closeout: FsaYearChainBundle; readonly transferEvidence: FsaSource | null }
  | { readonly kind: "close_no_transfer"; readonly request: FsaRequest }
);

export interface FsaRestrictedOriginalPublisher {
  readonly publisherId: string;
  readonly readActive: (query: { readonly scope: FsaEventReference["scope"]; readonly eventId: string; readonly context: FsaEventContext }) => {
    readonly completeThrough: Instant;
    readonly original: FsaRestrictedOriginal;
  } | undefined;
}

type CompactRequest = Omit<FsaRequest, "plan">;
type CompactPayroll = Extract<FsaRestrictedOriginal, { kind: "payroll" }>;
type CompactRestrictedOriginal =
  | (Omit<Extract<FsaRestrictedOriginal, { kind: "open" }>, "request"> & { readonly request: CompactRequest })
  | (Omit<CompactPayroll, "request"> & { readonly request: Omit<CompactPayroll["request"], "request"> & { readonly request: CompactRequest } })
  | (Omit<Extract<FsaRestrictedOriginal, { kind: "reimbursement" }>, "request"> & { readonly request: CompactRequest })
  | (Omit<Extract<FsaRestrictedOriginal, { kind: "close_no_transfer" }>, "request"> & { readonly request: CompactRequest })
  | Extract<FsaRestrictedOriginal, { kind: "close" }>;

export interface CompactFsaOriginal {
  readonly catalogId: string;
  readonly catalogDigest: string;
  readonly predecessor: NonNullable<QualifiedFsaEvent["compactHistory"]>["predecessor"];
  readonly paidAt: Instant | null;
  readonly original: CompactRestrictedOriginal;
}

export interface CompactFsaPrefix {
  readonly eventId: string;
  readonly ordinal: number;
  readonly digest: string;
}

/** A publisher owns both the immutable plan catalog and the complete active
 * event prefix. Each read must resolve the prefix at the actual cutoff,
 * including withdrawals and changed historical revisions. A publisher can
 * capture its exact published content with captureSourceData when installing
 * a revision so repeated reads share only that content's pure digest work. */
export interface CompactFsaRestrictedPublisher {
  readonly publisherId: string;
  readonly readEvent: (query: Parameters<FsaRestrictedOriginalPublisher["readActive"]>[0]) => {
    readonly completeThrough: Instant;
    readonly event: CompactFsaOriginal;
  } | undefined;
  readonly readCatalog: (query: { readonly scope: FsaEventReference["scope"]; readonly catalogId: string;
    readonly context: FsaEventContext }) => { readonly completeThrough: Instant; readonly plan: FsaRequest["plan"] } | undefined;
  /** Current prefix commitment at the selected event, independently maintained
   * when any historical event is revised or withdrawn. */
  readonly readFrontier: (query: Parameters<FsaRestrictedOriginalPublisher["readActive"]>[0]) => {
    readonly completeThrough: Instant;
    readonly prefix: CompactFsaPrefix;
    readonly predecessor: CompactFsaPrefix | null;
    readonly eventDigest: string;
  } | undefined;
}

const zero = Money.zero(USD);
const digest = (input: unknown) => sha256(canonicalSerialize(input));
const same = (a: unknown, b: unknown): boolean => a === undefined || b === undefined ? a === b : canonicalSerialize(a) === canonicalSerialize(b);
const invalid = (reason: string): never => { throw new ValidationError({ severity: "error",
  code: "FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED", entityType: "health_fsa", message: `FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED: ${reason}` }); };
const stableEvidence = ({ asOf: _asOf, verifiedThrough: _verifiedThrough, ...authority }: FsaSource) => authority;
function approvalDigest(receipt: FsaReceipt): string {
  const { payment: _payment, reimbursement, ...original } = receipt;
  if (!reimbursement || reimbursement.status !== "pending" && reimbursement.status !== "settled")
    return invalid("missing actual reimbursement approval");
  const { status: _status, settlementId: _settlementId, settledAt: _settledAt, ...approval } = reimbursement;
  return digest({ receipt: original, approval });
}
const stablePlanDigest = (plan: FsaRequest["plan"]) => digest({
  ...plan,
  planEvidence: plan.planEvidence && stableEvidence(plan.planEvidence),
  law: plan.law && { ...plan.law, evidence: stableEvidence(plan.law.evidence) },
  members: [...plan.members].sort((a, b) => a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0)
    .map(member => ({ ...member, evidence: stableEvidence(member.evidence) })),
  yearEnd: plan.yearEnd?.kind === "carryover" && plan.yearEnd.nextEnrollment
    ? { ...plan.yearEnd, nextEnrollment: { ...plan.yearEnd.nextEnrollment, evidence: stableEvidence(plan.yearEnd.nextEnrollment.evidence) } }
    : plan.yearEnd,
});
// Only independently captured, recursively immutable data can share pure
// digest work. Every publisher read is still performed at the actual cutoff.
const immutableDigests = new WeakMap<object, string>();
function immutableDigest(value: object): string {
  if (!isImmutableSourceCapture(value)) return digest(value);
  const existing = immutableDigests.get(value);
  if (existing !== undefined) return existing;
  const result = digest(value);
  immutableDigests.set(value, result);
  return result;
}
export const compactFsaCatalogDigest = (plan: FsaRequest["plan"]): string => immutableDigest(plan);
export function compactFsaOriginalDigest(event: CompactFsaOriginal): string {
  if (event.original.kind !== "close") return immutableDigest(event);
  const { closeout, ...original } = event.original;
  const pin = qualifiedFsaCloseoutPin(closeout);
  return pin === undefined ? digest(event) : digest({ ...event, original: { ...original, closeout: pin } });
}

/** Publisher-side append commitment. The predecessor must be resolved from
 * the active source inventory at the requested cutoff, never copied from the
 * event's declared predecessor. Changes invalidate dependent commitments. */
export function compactFsaPrefix(publisherId: string, scope: FsaEventReference["scope"],
  event: CompactFsaOriginal, predecessor: CompactFsaPrefix | null): CompactFsaPrefix {
  return compactPrefixLink(publisherId, scope, event.original.eventId, compactFsaOriginalDigest(event), predecessor);
}

function compactPrefixLink(publisherId: string, scope: FsaEventReference["scope"], eventId: string,
  eventDigest: string, predecessor: CompactFsaPrefix | null): CompactFsaPrefix {
  const ordinal = (predecessor?.ordinal ?? -1) + 1;
  return { eventId, ordinal, digest: digest({ version: "fsa-active-prefix/v1", publisherId, scope,
    eventId, ordinal, predecessor, eventDigest }) };
}

function compactRows(request: FsaRequest, effect?: FsaRestrictedEffect) {
  const funding = request.payroll.map(row => ({ id: JSON.stringify(["funding", row.contributionId]),
    digest: digest(effect?.kind === "employee" || effect?.kind === "employer"
      ? { ...row, status: "previously_posted", postingRef: effect.postingRef } : row) }));
  const claims = request.receipts.map(row => ({ id: JSON.stringify(["claim", row.proofId]), digest: digest(row) }));
  return [...funding, ...claims];
}

export function registerCompactFsaRestrictedPublisher(publisher: CompactFsaRestrictedPublisher): void {
  const publisherId = publisher.publisherId;
  const readEvent = publisher.readEvent.bind(publisher), readCatalog = publisher.readCatalog.bind(publisher);
  const readFrontier = publisher.readFrontier.bind(publisher);
  // The weak keys belong to source snapshots, and only the latest exact
  // qualification of each event is retained. Recheck the content digest even
  // when a provider returns the same snapshot. This memo retains only pure
  // calculations, never publisher availability or currentness.
  const evaluations = new WeakMap<CompactFsaOriginal, { readonly digest: string;
    readonly context: string; readonly result: QualifiedFsaEvent }>();
  registerFsaRestrictedAuthority(publisher.publisherId, (reference, context, paycheck) => {
    if (reference.version !== "fsa-restricted-original/v2") return invalid("compact publisher requires its versioned reference");
    const query = immutableConfiguration({ scope: reference.scope, eventId: reference.eventId, context: {
      runId: context.runId, eventAt: context.eventAt, asOf: context.asOf, dataCutoff: context.dataCutoff,
    } });
    const published = readEvent(query);
    if (published?.event.original.kind === "close" &&
        !requalifyFsaCloseout(published.event.original.closeout, query.context, civilDate(context.eventAt.slice(0, 10))))
      return invalid("compact closeout requires independently checked adjacent-year originals");
    const paidTimes = published?.event.original.kind === "close" ? qualifiedFsaCloseoutPaidTimes(published.event.original.closeout) : undefined;
    const result = immutableConfiguration(published);
    if (!result || result.completeThrough !== context.dataCutoff)
      return invalid("changed, unavailable or incomplete compact source prefix");
    const { event } = result;
    // The adjacent-year pin is tied to the original bundle's identity. For
    // ordinary events, compute the commitment of the actual captured content.
    const sourceDigest = event.original.kind === "close" ? compactFsaOriginalDigest(published!.event) : compactFsaOriginalDigest(event);
    const catalog = immutableConfiguration(readCatalog({ scope: reference.scope, catalogId: event.catalogId, context: query.context }));
    if (!event.catalogId.trim() || !catalog || catalog.completeThrough !== context.dataCutoff || compactFsaCatalogDigest(catalog.plan) !== event.catalogDigest)
      return invalid("changed or unavailable independent plan catalog");
    const frontier = immutableConfiguration(readFrontier(query));
    const expected = compactPrefixLink(publisherId, reference.scope, event.original.eventId, sourceDigest, event.predecessor);
    if (!frontier || frontier.completeThrough !== context.dataCutoff || frontier.eventDigest !== sourceDigest ||
        !same(frontier.predecessor, event.predecessor) || !same(frontier.prefix, expected) || expected.digest !== reference.digest)
      return invalid("independent active source frontier changed or is incomplete");
    const raw = event.original;
    if (raw.status !== "active" || raw.eventId !== reference.eventId || !raw.revisionId.trim() ||
        instant(raw.effectiveAt) !== context.eventAt || instant(raw.publishedAt) > instant(raw.knownAt) ||
        raw.publishedAt > context.asOf || raw.knownAt > context.dataCutoff)
      return invalid("withdrawn, changed or unavailable compact original");
    // The adjacent-year closeout additionally depends on live independent
    // year-chain publishers and must always complete its full qualification.
    const memoizable = raw.kind !== "close" && raw.kind !== "close_no_transfer";
    const evaluationContext = memoizable ? canonicalSerialize({ reference, context: query.context, paycheck }) : "";
    const previous = memoizable ? evaluations.get(event) : undefined;
    if (previous && previous.context === evaluationContext && previous.digest === sourceDigest) {
      // The compact append has exactly one independently sourced pending
      // contribution. Employee payroll additionally depends on the live BANK
      // route and/or premium original; grants and the other append events
      // have no such external reads during this evaluation.
      if (raw.kind === "payroll" && previous.result.effect.kind === "employee") {
        const funding = raw.contributions[0]?.funding;
        const payroll = previous.result.payroll;
        if (funding?.kind !== "employee" || !payroll) return invalid("FSA_ORIGINAL_PAYCHECK_INVALID");
        let current: boolean;
        try {
          current = observeFsaPaycheckSources(funding.paycheck, payroll.original, query.context);
        } catch {
          return invalid("FSA_ORIGINAL_PAYCHECK_INVALID");
        }
        if (!current) return invalid("FSA_ORIGINAL_PAYCHECK_INVALID");
      }
      return previous.result;
    }
    const local = raw.kind === "close" ? raw.closeout.inputs.prior : raw.kind === "payroll" ? raw.request.request : raw.request;
    const request: FsaRequest = { ...local, plan: catalog.plan };
    // Append qualification uses only independently sourced new rows. Historical
    // amounts and identities are reconciled against the committed predecessor
    // by the canonical state writer. Terminal evaluation still receives the
    // full independently published history and uses the unchanged owner.
    const terminal = raw.kind === "close_no_transfer" || raw.kind === "close";
    if (!terminal && (request.priorCarryover?.consumedProofIds.length || raw.kind === "open" && (request.payroll.length || request.receipts.length) ||
        raw.kind === "payroll" && (request.payroll.length !== 1 || request.payroll[0]?.status !== "pending" || request.receipts.length) ||
        raw.kind === "reimbursement" && (request.payroll.length || request.receipts.length !== 1)))
      return invalid("compact event requires an exact append-only current-year inventory");
    if (raw.kind === "close" && compactFsaCatalogDigest(raw.closeout.inputs.prior.plan) !== event.catalogDigest)
      return invalid("compact closeout requires independently checked adjacent-year originals");
    const original: FsaRestrictedOriginal = raw.kind === "close" ? raw : raw.kind === "payroll"
      ? { ...raw, request: { ...raw.request, request } } : { ...raw, request };
    const qualified = qualify(original, reference.scope, query.context, paycheck, paidTimes);
    if (!terminal && (qualified.pendingClaims.length || qualified.postedFunding.length || qualified.settledClaims.length))
      return invalid("compact append cannot omit an actual historical or pending approval transition");
    if ((raw.kind === "reimbursement") !== (event.paidAt !== null) ||
        event.paidAt !== null && (instant(event.paidAt) > context.eventAt || qualified.paidOriginals.length !== 1 ||
          qualified.paidOriginals[0]!.paidAt !== event.paidAt.slice(0, 10)))
      return invalid("compact reimbursement requires the exact paid instant");
    const row = raw.kind === "payroll" ? raw.contributions.find(row => row.contribution.contributionId === raw.contributionId) : undefined;
    const election = row?.funding.kind === "employee" ? { id: row.election.id,
      ownerDigest: digest({ election: row.election, job: [row.funding.paycheck.employmentId, row.funding.paycheck.incomeId] }) } : undefined;
    const effect = qualified.effect.kind === "employee" && row?.funding.kind === "employee" ? { ...qualified.effect,
      aliases: [...qualified.effect.aliases, digest(["payroll-occurrence", row.funding.paycheck.incomeId, row.funding.paycheck.occurrenceId])] }
      : qualified.effect;
    const evaluation: QualifiedFsaEvent = { ...qualified, effect,
      ...(event.paidAt === null ? {} : { paidTimes: [{ expensePaymentId: qualified.paidOriginals[0]!.expensePaymentId, occurredAt: event.paidAt }] }),
      compactHistory: { catalogId: event.catalogId, catalogDigest: event.catalogDigest,
      predecessor: event.predecessor, mode: terminal ? "terminal" : "append", rows: compactRows(request, effect),
      ...(raw.kind === "close" ? { successorRows: compactRows(raw.closeout.inputs.successor) } : {}),
      ...(election ? { election } : {}) } };
    if (!memoizable) return evaluation;
    const snapshot = immutableConfiguration(evaluation);
    evaluations.set(event, { digest: sourceDigest, context: evaluationContext, result: snapshot });
    return snapshot;
  });
}
export const fsaRestrictedOriginalDigest = (original: FsaRestrictedOriginal): string => {
  if (original.kind !== "close") return digest(original);
  const { closeout, ...event } = original;
  const pin = qualifiedFsaCloseoutPin(closeout);
  return pin === undefined ? digest(original) : digest({ ...event, closeout: pin });
};

export function registerFsaRestrictedOriginalPublisher(publisher: FsaRestrictedOriginalPublisher): void {
  const read = publisher.readActive.bind(publisher);
  registerFsaRestrictedAuthority(publisher.publisherId, (reference, context, paycheck) => {
    if (reference.version !== "fsa-restricted-original/v1") return invalid("legacy publisher requires its original reference");
    const query = immutableConfiguration({ scope: reference.scope, eventId: reference.eventId, context: {
      runId: context.runId, eventAt: context.eventAt, asOf: context.asOf, dataCutoff: context.dataCutoff,
    } });
    const result = read(query);
    if (result?.original.kind === "close" &&
        !requalifyFsaCloseout(result.original.closeout, query.context, civilDate(context.eventAt.slice(0, 10))))
      return invalid("closeout requires independently checked year-chain originals");
    const sourceDigest = result && fsaRestrictedOriginalDigest(result.original);
    const paidTimes = result?.original.kind === "close" ? qualifiedFsaCloseoutPaidTimes(result.original.closeout) : undefined;
    const response = immutableConfiguration(result);
    if (!response || response.completeThrough !== context.dataCutoff) return invalid("incomplete source frontier");
    const { original } = response;
    if (original.status !== "active" || original.eventId !== reference.eventId || !original.revisionId.trim() ||
        instant(original.effectiveAt) !== context.eventAt || instant(original.publishedAt) > instant(original.knownAt) ||
        original.publishedAt > context.asOf || original.knownAt > context.dataCutoff ||
        (sourceDigest !== reference.digest && (original.kind !== "close" || digest(original) !== reference.digest)))
      return invalid("withdrawn, changed or unavailable source revision");
    return qualify(original, reference.scope, query.context, paycheck, paidTimes);
  });
}

function qualify(original: FsaRestrictedOriginal, scope: FsaEventReference["scope"],
  context: FsaEventContext, paycheck?: HouseholdBankEventContext,
  paidTimes?: ReturnType<typeof qualifiedFsaCloseoutPaidTimes>): QualifiedFsaEvent {
  const request = original.kind === "close" ? original.closeout.inputs.prior
    : original.kind === "payroll" ? original.request.request : original.request;
  const { plan } = request;
  const date = context.eventAt.slice(0, 10);
  if (fsaScopeId(plan) !== fsaScopeId(scope) || request.evaluatedAt !== date || request.historyThrough !== date)
    return invalid("different plan or incomplete event-date history");
  const evaluation = evaluateFsa(request);
  if (evaluation.entitlementCoverage !== "complete" || evaluation.yearEndCoverage !== "complete" || !evaluation.entitlement)
    return invalid("incomplete plan, law or evaluation");
  const currentClaim = original.kind === "reimbursement" ? original.medicalProofId : undefined;
  const base = { planDigest: stablePlanDigest(plan), legacyPlanDigest: digest(plan),
    openingTransfer: request.priorCarryover, ...financialHistory(request, evaluation, currentClaim),
    baseline: { employeeElection: plan.annualElection, employerElection: plan.employerContribution,
      employeeFunded: zero, employerFunded: zero, currentRemaining: plan.annualElection.plus(plan.employerContribution),
      priorRemaining: request.priorCarryover?.amount ?? zero } };

  if (original.kind === "open") {
    if (date < plan.period.start || date >= plan.period.endExclusive || base.postedFunding.length || base.settledClaims.length)
      return invalid("opening cannot manufacture actual funding or a historical reimbursement");
    return { ...base, effect: { kind: "open", transferId: request.priorCarryover?.transferId ?? null } };
  }
  if (original.kind === "payroll") return qualifyPayroll(original, scope, context, paycheck, base);
  if (original.kind === "reimbursement") {
    const claim = evaluation.claims.find(row => row.proofId === original.medicalProofId);
    const raw = request.receipts.find(row => row.proofId === original.medicalProofId);
    if (!claim || claim.status !== "previously_settled" || !claim.settlementId || raw?.payment.status !== "paid" ||
        raw.receiptId !== original.medicalReceiptId || raw.payment.paymentRef !== original.expensePaymentId ||
        raw.reimbursement?.status !== "settled" || raw.reimbursement.settledAt !== date)
      return invalid("reimbursement has no approved paid original and exact lot allocation");
    const amountFor = (planYearId: string | undefined) => claim.allocations.filter(row => row.planYearId === planYearId)
      .reduce((sum, row) => sum.plus(row.amount), zero);
    return { ...base, adjudicatedAt: raw.reimbursement.adjudicatedAt, approvalDigest: approvalDigest(raw),
      effect: { kind: "reimbursement", receiptId: original.receiptId, medicalProofId: claim.proofId,
      medicalReceiptId: raw.receiptId, expensePaymentId: raw.payment.paymentRef, settlementId: claim.settlementId, claimId: claim.claimId,
      requestDigest: digest(request),
      current: amountFor(plan.planYearId), prior: amountFor(request.priorCarryover?.from.planYearId),
      aliases: [claim.proofId, raw.receiptId, raw.payment.paymentRef, claim.settlementId, claim.claimId] } };
  }

  const disposition = evaluation.disposition;
  if (disposition?.status !== "proposed" ||
      evaluation.claims.some(claim => claim.settlementRequired || claim.grossAmount.compare(claim.incurredAmount) < 0) ||
      request.receipts.some(row => row.reimbursement?.status === "pending" ||
        row.reimbursement?.status === "not_adjudicated" && row.decision?.kind !== "denied" && row.decision?.eligibleAmount.isPositive()))
    return invalid("closeout has unexpired runout or unsettled claims");
  if (original.kind === "close_no_transfer") {
    if (disposition.kind === "carryover" || !disposition.carryover.isZero())
      return invalid("carryover requires independently qualified adjacent-year originals");
    return { ...base, effect: { kind: "close", forfeiture: disposition.forfeiture, transfer: null } };
  }
  const { closeout, transferEvidence } = original;
  if (!paidTimes) return invalid("closeout requires exact independently sourced paid instants");
  if (closeout.proposalCoverage !== "complete" || date < closeout.closeDueAt || !closeout.closingEntitlement)
    return invalid("closeout has unexpired runout, unsettled claims or incomplete plan terms");
  let transfer: Extract<FsaRestrictedEffect, { kind: "close" }>["transfer"] = null;
  if (closeout.proposedCarryover.isPositive()) {
    const law = closeout.inputs.carryoverLaw;
    if (!law || !transferEvidence || transferEvidence.ruleFamily !== "health_fsa_finalized_carryover" ||
        transferEvidence.subjectId !== closeout.transferId || transferEvidence.projectionStatus !== "verified" ||
        transferEvidence.start > plan.period.start || transferEvidence.endExclusive < plan.period.endExclusive ||
        transferEvidence.asOf > date || transferEvidence.verifiedThrough < date)
      return invalid("missing qualified successor transfer evidence");
    transfer = { from: closeout.from, fromPeriod: plan.period, to: closeout.to, transferId: closeout.transferId,
      effectiveAt: closeout.effectiveAt, sourceClosingEntitlement: closeout.closingEntitlement, planCap: law.planCap,
      legalCap: law.legalCap, amount: closeout.proposedCarryover, yearEndKind: "carryover", finalized: true, evidence: transferEvidence };
  }
  return { ...base, paidTimes: paidTimes.prior, effect: { kind: "close", forfeiture: closeout.proposedForfeiture, transfer },
    successor: { planDigest: stablePlanDigest(closeout.inputs.successor.plan),
      ...financialHistory(closeout.inputs.successor, closeout.evaluations.successor), paidTimes: paidTimes.successor } };
}

function financialHistory(request: FsaRequest, evaluation: ReturnType<typeof evaluateFsa>, excludeClaim?: string) {
  const paidOriginals = request.receipts.flatMap(row => row.payment.status === "paid" ? [{
    expensePaymentId: row.payment.paymentRef, receiptId: row.receiptId, memberId: row.memberId, payeeId: row.payeeId,
    paidAt: row.payment.paidAt, amount: row.payment.amount,
  }] : []);
  const pending = new Map(request.receipts.flatMap(row => row.reimbursement?.status === "pending"
    ? [[row.proofId, { row, approval: row.reimbursement }] as const] : []));
  const pendingClaims: QualifiedFsaEvent["pendingClaims"][number][] = [];
  let currentReserved = zero, priorReserved = zero;
  for (const claim of evaluation.claims) {
    const pendingOriginal = pending.get(claim.proofId);
    if (!pendingOriginal) continue;
    const { row, approval } = pendingOriginal;
    const current = claim.allocations.find(row => row.planYearId === request.plan.planYearId)?.amount ?? zero;
    const prior = claim.allocations.find(row => row.planYearId === request.priorCarryover?.from.planYearId)?.amount ?? zero;
    if (claim.status !== "pending" || !claim.settlementRequired || claim.settlementId !== null ||
        !current.plus(prior).isPositive() || !current.plus(prior).equals(approval.approvedAmount) ||
        claim.effectiveAt !== approval.adjudicatedAt)
      return invalid("pending approval requires exact owner-qualified positive allocation and adjudication date");
    currentReserved = currentReserved.plus(current);
    priorReserved = priorReserved.plus(prior);
    pendingClaims.push({ medicalProofId: claim.proofId, medicalReceiptId: claim.receiptId,
      expensePaymentId: claim.payment.status === "paid" ? claim.payment.paymentRef : null,
      claimId: claim.claimId, adjudicatedAt: approval.adjudicatedAt, approvalDigest: approvalDigest(row), current, prior });
  }
  if (pendingClaims.length !== pending.size) return invalid("documentary pending approval lacks an owner-qualified claim");
  return {
    paidOriginals, pendingClaims, reservations: { current: currentReserved, prior: priorReserved },
    postedFunding: request.payroll.flatMap(row => row.status === "previously_posted" && row.postingRef
      ? [{ contributionId: row.contributionId, postingRef: row.postingRef, amount: row.amount }] : []),
    settledClaims: evaluation.claims.flatMap(claim => claim.settlementId && claim.proofId !== excludeClaim
      ? [{ medicalProofId: claim.proofId, settlementId: claim.settlementId, amount: claim.grossAmount,
        current: claim.allocations.find(row => row.planYearId === request.plan.planYearId)?.amount ?? zero,
        prior: claim.allocations.find(row => row.planYearId === request.priorCarryover?.from.planYearId)?.amount ?? zero }] : []),
  };
}

function qualifyPayroll(original: Extract<FsaRestrictedOriginal, { kind: "payroll" }>, scope: FsaEventReference["scope"],
  context: FsaEventContext, paycheck: HouseholdBankEventContext | undefined,
  base: Omit<QualifiedFsaEvent, "effect">): QualifiedFsaEvent {
  const { request, contributions, journals } = original;
  const byContribution = new Map(contributions.map(row => [row.contribution.contributionId, row]));
  const byJournal = new Map(journals.map(row => [canonicalSerialize(row.ref), row.transaction]));
  if (contributions.length !== request.request.payroll.length ||
      byContribution.size !== contributions.length || byJournal.size !== journals.length)
    return invalid("ambiguous payroll source inventory");
  const originals: FsaPayrollOriginals = { request: () => request,
    contribution: id => byContribution.get(id),
    journal: ref => byJournal.get(canonicalSerialize(ref)) };
  const decision = proposeFsaPayrollBindings({ scope, context, originals });
  const row = originals.contribution(original.contributionId);
  const binding = decision.bindings.find(item => item.contributionId === original.contributionId);
  if (decision.coverage !== "conditional" || !row || !binding || binding.effectiveAt !== context.eventAt)
    return invalid(decision.diagnostics.map(item => item.diagnosticCode).join(", ") || "no exact funding authorization");
  const aliases = [binding.claimId, binding.authorizationId, digest(binding.sourceRef)];
  if (row.funding.kind === "employer_grant") {
    if (paycheck || original.final || original.wageBases.length) return invalid("an employer grant cannot post a household journal");
    return { ...base, effect: { kind: "employer", contributionId: binding.contributionId, amount: binding.authorizedEmployer,
      postingRef: row.funding.grantId, aliases: [...aliases, row.funding.grantId] } };
  }
  const w = row.funding.paycheck;
  const noFsa = originals.journal(w.journal);
  if (!paycheck || !noFsa || !original.final || w.premiumInventory === undefined ||
      paycheck.eventId !== w.transactionId || paycheck.eventAt !== w.dueAt || paycheck.direction !== "credit" ||
      paycheck.personId !== w.ownerId || paycheck.householdId !== w.householdId || paycheck.bankAccountId !== w.bank.id)
    return invalid("payroll does not bind the exact owned BANK and complete signed no-FSA inventory");
  const amount = binding.authorizedEmployee;
  const cash = noFsa.legs.find(leg => leg.type === "cash");
  const net = w.netCash.minus(amount);
  if (net.isNegative()) return invalid("FSA salary reduction exceeds gross payroll cash capacity");
  const expenseId = fsaPayrollExpenseId(scope, binding.claimId);
  if (noFsa.legs.some(leg => leg.type === "expense" && leg.entityId === expenseId)) return invalid("payroll expense identity aliases premium");
  const expected = createAccountingTransaction({ ...noFsa, legs: [
    ...noFsa.legs.filter(leg => leg.type !== "cash" && leg.type !== "income"),
    ...(amount.isZero() ? [] : [createAccountingLeg({ type: "expense", posting: "debit", entityId: expenseId, amount })]),
    ...(cash && net.isPositive() ? [createAccountingLeg({ ...cash, amount: net })] : []),
    ...noFsa.legs.filter(leg => leg.type === "income"),
  ] });
  assertBalanced(noFsa);
  if (!same(expected, original.final)) return invalid("independently signed final journal differs");
  const bases = decision.diagnostics.some(item => item.affectedOutput === "tax" && item.contributionId === original.contributionId)
    ? [] : original.wageBases.filter(base =>
    row.wageBases.facts.some(fact => fact.jurisdiction === base.jurisdiction && fact.regime === base.regime && fact.ruleId === base.ruleId &&
      fact.evidence.sourceId === base.legalPlanSourceId && fact.evidence.sourceVersion === base.legalPlanSourceVersion &&
      fact.evidence.publishedAt === base.publishedAt && fact.evidence.knownAt === base.knownAt &&
      fact.evidence.effectiveFrom === base.effectiveFrom && fact.evidence.effectiveUntil === base.effectiveUntil) &&
    [base.before, base.exclusion, base.after].every(value => value instanceof Money && value.currency.equals(USD) &&
      value.amount.fitsScale(2) && !value.isNegative()) && base.exclusion.compare(amount) <= 0 &&
    base.before.compare(w.gross) <= 0 && base.before.minus(base.exclusion).equals(base.after));
  return { ...base, effect: { kind: "employee", contributionId: binding.contributionId, amount,
    postingRef: w.transactionId, aliases: [...aliases, w.transactionId, digest(w.journal)] },
    payroll: { original: noFsa, final: original.final, amount, wageBases: bases, wageBaseFacts: row.wageBases.facts,
      employerId: w.employerId, employmentId: w.employmentId,
      incomeId: w.incomeId, occurrenceId: w.occurrenceId, bankAccountId: w.bank.id, bankOwnerId: w.bank.ownerId,
      withholding: w.withholding, contributions: w.contributions } };
}

export function fsaPayrollExpenseId(scope: FsaEventReference["scope"], claimId: string) {
  const hash = digest(["fsa-payroll-expense/v1", fsaScopeId(scope), claimId]);
  return domainId("expense", `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`);
}
