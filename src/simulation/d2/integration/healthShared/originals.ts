import { assertBalanced, createAccountingLeg, createAccountingTransaction, type AccountingTransaction } from "../../../../accounting/index.js";
import { ValidationError } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { registerFsaRestrictedAuthority, type AppliedPayrollHealthWageBase, type HouseholdBankEventContext } from "../../../../state/index.js";
import { civilDate, instant, type Instant } from "../../../../time/index.js";
import { Money, USD } from "../../../../values/index.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../run.js";
import { evaluateFsa, fsaScopeId, type FsaRequest, type FsaSource } from "../../health/fsa/index.js";
import { proposeFsaPayrollBindings, type FsaOriginalContribution, type FsaPayrollOriginals } from "../../health/fsa/payrollBinding/index.js";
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

const zero = Money.zero(USD);
const digest = (input: unknown) => sha256(canonicalSerialize(input));
const same = (a: unknown, b: unknown): boolean => a === undefined || b === undefined ? a === b : canonicalSerialize(a) === canonicalSerialize(b);
const invalid = (reason: string): never => { throw new ValidationError({ severity: "error",
  code: "FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED", entityType: "health_fsa", message: `FSA_RESTRICTED_ORIGINAL_NOT_ADMITTED: ${reason}` }); };
const stableEvidence = ({ asOf: _asOf, verifiedThrough: _verifiedThrough, ...authority }: FsaSource) => authority;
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
export const fsaRestrictedOriginalDigest = (original: FsaRestrictedOriginal): string => {
  if (original.kind !== "close") return digest(original);
  const { closeout, ...event } = original;
  const pin = qualifiedFsaCloseoutPin(closeout);
  return pin === undefined ? digest(original) : digest({ ...event, closeout: pin });
};

export function registerFsaRestrictedOriginalPublisher(publisher: FsaRestrictedOriginalPublisher): void {
  const read = publisher.readActive.bind(publisher);
  registerFsaRestrictedAuthority(publisher.publisherId, (reference, context, paycheck) => {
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
    return { ...base, adjudicatedAt: raw.reimbursement.adjudicatedAt,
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
  const pending = new Set(request.receipts.filter(row => row.reimbursement?.status === "pending").map(row => row.proofId));
  const pendingClaims: QualifiedFsaEvent["pendingClaims"][number][] = [];
  let currentReserved = zero, priorReserved = zero;
  for (const claim of evaluation.claims) {
    if (!pending.has(claim.proofId)) continue;
    const current = claim.allocations.find(row => row.planYearId === request.plan.planYearId)?.amount ?? zero;
    const prior = claim.allocations.find(row => row.planYearId === request.priorCarryover?.from.planYearId)?.amount ?? zero;
    currentReserved = currentReserved.plus(current);
    priorReserved = priorReserved.plus(prior);
    pendingClaims.push({ medicalProofId: claim.proofId, medicalReceiptId: claim.receiptId,
      expensePaymentId: claim.payment.status === "paid" ? claim.payment.paymentRef : null,
      claimId: claim.claimId, adjudicatedAt: claim.effectiveAt, current, prior });
  }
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
