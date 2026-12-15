import { accountingTransactionId, createAccountingLeg, createAccountingTransaction, type AccountingTransaction } from "../../../../accounting/index.js";
import { domainId } from "../../../../identity/index.js";
import { claimId, recognitionId, settlementId } from "../../../../semantics/identity.js";
import { applyConsumerDebtPosting, consumerHelocChargeLiabilityId, helocPrincipalGenesis, measureHelocPrincipalHistory,
  postedHelocPrincipalCount, postedHelocPrincipalPrefix, sameHelocPrincipalRun,
  type AuthoritativeState, type ConsumerDebtPostingEvidence, type HelocPrincipalHistoryView } from "../../../../state/index.js";
import { instant, type Instant, type Period } from "../../../../time/index.js";
import { Money, USD } from "../../../../values/index.js";
import { proposeHeloc, type HelocRequest } from "../../debt/heloc/index.js";
import { helocServiceSourceCovers, proposeCompactHelocPhaseObligation, proposeHelocPhaseObligation, proposeHelocPhaseServicing,
  supportsHelocDrawInterestPayment,
  type CompactPrincipalCheckpoint, type DatedPayment, type PhaseObligationRequest,
  type PhaseServicingRequest, type PrincipalCheckpoint } from "../../debt/heloc/phaseServicing.js";
import { markConsumerDebtWork } from "../../../intraperiodScheduler.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { qualifyConsumerDebtBank } from "./bank.js";
import { consumerDebtJournalFacts, consumerDebtTraceRefs, incompleteConsumerDebt, readObservedIssuer, sameConsumerDebtData as same } from "./execution.js";
import { consumerDebtOriginalQuery, rejectConsumerDebtSource, type ConsumerDebtOriginalQuery } from "./references.js";

interface ServiceDocument {
  readonly issuerId: string;
  readonly effectiveAt: Instant;
  readonly feeNature: "none" | "documented_service_expense";
}
export type ConsumerHelocServiceOriginal = ServiceDocument & { readonly version: "b1-heloc-service-document/v1" } & (
  { readonly phase?: "amortizing" | "balloon"; readonly request: PhaseServicingRequest } |
  { readonly phase: "interest_only_draw"; readonly request: {
      readonly line: HelocRequest; readonly checkpoint: PrincipalCheckpoint; readonly payment: DatedPayment; readonly terms?: never;
    } }
);
type DrawInterestObligation<Checkpoint = PrincipalCheckpoint> = { readonly line: HelocRequest; readonly checkpoint: Checkpoint; readonly terms?: never };
export type ConsumerHelocObligationOriginal = ServiceDocument & { readonly version: "b1-heloc-obligation-document/v1" } & (
  { readonly phase?: "amortizing" | "balloon"; readonly request: PhaseObligationRequest } |
  { readonly phase: "interest_only_draw"; readonly request: DrawInterestObligation }
);
export type CompactConsumerHelocObligationOriginal = ServiceDocument & { readonly version: "b1-heloc-obligation-document/v2" } & (
  { readonly phase?: "amortizing" | "balloon"; readonly request: PhaseObligationRequest<CompactPrincipalCheckpoint> } |
  { readonly phase: "interest_only_draw"; readonly request: DrawInterestObligation<CompactPrincipalCheckpoint> }
);
export interface ConsumerHelocPaymentOriginal {
  readonly version: "b1-heloc-payment-document/v1";
  readonly effectiveAt: Instant;
  readonly issuerId: string;
  readonly payment: DatedPayment;
}

function document(value: unknown): value is ConsumerHelocServiceOriginal | ConsumerHelocObligationOriginal | CompactConsumerHelocObligationOriginal {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<ConsumerHelocServiceOriginal | ConsumerHelocObligationOriginal | CompactConsumerHelocObligationOriginal>;
  if (row.version === "b1-heloc-obligation-document/v2") {
    const checkpoint = row.request?.checkpoint;
    return typeof row.issuerId === "string" && checkpoint != null &&
      checkpoint.version === "b1-heloc-principal-checkpoint/v1" && !("history" in checkpoint) &&
      !("payment" in row.request!) && Number.isSafeInteger(checkpoint.count) && checkpoint.count >= 0 &&
      /^sha256:[a-f0-9]{64}$/.test(checkpoint.commitment);
  }
  return (row.version === "b1-heloc-service-document/v1" || row.version === "b1-heloc-obligation-document/v1") &&
    row.request != null && typeof row.request === "object" && typeof row.issuerId === "string" &&
    (row.version === "b1-heloc-obligation-document/v1" ? !("payment" in row.request) : "payment" in row.request && row.request.payment != null);
}

function paymentDocument(value: unknown): value is ConsumerHelocPaymentOriginal {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<ConsumerHelocPaymentOriginal>;
  return row.version === "b1-heloc-payment-document/v1" && typeof row.issuerId === "string" &&
    row.payment != null && typeof row.payment === "object";
}

function interestOnly({ line, checkpoint }: DrawInterestObligation<PrincipalCheckpoint | CompactPrincipalCheckpoint>) {
  const proposal = proposeHeloc(line).proposals[0];
  if (!proposal) return undefined;
  const interest = proposal.interestExpenseProposal.amount;
  if (checkpoint.closingAt !== line.period.endExclusive || !checkpoint.closingPrincipal.equals(proposal.closingPrincipalIfExecuted) ||
      ("history" in checkpoint && !proposal.movements.every(movement => checkpoint.history.some(row => row.operationId === movement.operationId &&
        row.authorizationId === movement.authorizationId && row.effectiveAt === movement.effectiveAt && row.kind === movement.kind &&
        row.principal.equals(movement.liabilityDelta.isNegative() ? movement.liabilityDelta.negated() : movement.liabilityDelta)))))
    rejectConsumerDebtSource("Interest-only installment differs from the line's rederived B1 accrual and principal movements");
  return { interest_due: interest, fees_due: Money.zero(USD), principal_due: Money.zero(USD), gross_due: interest, dueAt: proposal.claim.dueAt,
    claimId: proposal.claim.claimId, interestClaimId: proposal.claim.claimId, finalBalanceIntent: { opening: proposal.closingPrincipalIfExecuted } };
}

function serviceOriginal(query: ConsumerDebtOriginalQuery, includePayment = true) {
  const separatePaymentQuery = consumerDebtOriginalQuery(query.binding, query.run, query.eventAt, undefined, "heloc_payment");
  const dueQuery = query.issuerPurpose === "heloc_payment"
    ? consumerDebtOriginalQuery(query.binding, query.run, query.eventAt, undefined, "heloc_service") : query;
  const source = readObservedIssuer(dueQuery, document);
  if (!source) return undefined;
  const original = source.original;
  const { issuerId, request, effectiveAt, feeNature } = original;
  const { line, terms } = request;
  const { binding, run } = query;
  if (instant(effectiveAt) !== effectiveAt ||
      binding.family !== "heloc" || issuerId !== binding.issuerId || line.lineId !== binding.issuerAccountId ||
      line.householdId !== binding.householdId || line.ownerId !== binding.legalOwnerId || line.borrowerId !== binding.personId ||
      line.liabilityAccountId !== binding.liabilityId || line.bankAccountId !== binding.bankAccountId || !line.currency.equals(USD) ||
      line.evaluatedAsOf > run.dataCutoff.slice(0, 10) || (terms?.issuerQuote && terms.issuerQuote.issuerId !== issuerId))
    rejectConsumerDebtSource("HELOC installment conflicts with its actual run, issuer or canonical parties");
  const separate = original.version !== "b1-heloc-service-document/v1";
  const independent = separate && includePayment ? readObservedIssuer(separatePaymentQuery, paymentDocument) : undefined;
  if (independent && (independent.original.issuerId !== issuerId || independent.original.effectiveAt !== effectiveAt))
    rejectConsumerDebtSource("HELOC payment names a different due original");
  const payment = separate ? independent?.original.payment : original.request.payment;
  const proposal = original.phase === "interest_only_draw" ? interestOnly(original.request)
    : original.version === "b1-heloc-obligation-document/v2" ? proposeCompactHelocPhaseObligation(original.request).proposals[0]
    : original.version === "b1-heloc-obligation-document/v1" ? proposeHelocPhaseObligation(original.request).proposals[0]
    : proposeHelocPhaseServicing(original.request).proposals[0];
  if (!proposal) return { source, effectiveAt };
  if (effectiveAt.slice(0, 10) !== proposal.dueAt || (payment && (payment.effectiveAt !== proposal.dueAt ||
      payment.claimId !== proposal.claimId || !payment.amount.equals(proposal.gross_due) ||
      payment.actorId !== line.borrowerId || payment.bankAccountId !== line.bankAccountId)))
    rejectConsumerDebtSource("HELOC payment or charge conflicts with the exact installment or parties");
  if (independent && payment && original.phase !== "interest_only_draw" &&
      !(original.version === "b1-heloc-obligation-document/v2" ? proposeCompactHelocPhaseObligation(original.request, payment)
        : proposeHelocPhaseServicing({ ...original.request, payment })).proposals[0])
    rejectConsumerDebtSource("HELOC payment does not qualify against the independent obligation");
  if (payment && original.version === "b1-heloc-obligation-document/v2" && original.phase === "interest_only_draw" &&
      !supportsHelocDrawInterestPayment(line, payment))
    rejectConsumerDebtSource("HELOC draw-period interest payment lacks matching sourced authorization and dates");
  if (feeNature !== (proposal.fees_due.isPositive() ? "documented_service_expense" : "none"))
    rejectConsumerDebtSource("HELOC charge lacks independently documented fee character");
  const charge = proposal.interest_due.plus(proposal.fees_due), principal = proposal.principal_due;
  const liabilityId = domainId("liability", binding.liabilityId), bankId = domainId("account", binding.bankAccountId);
  const chargeLiabilityId = consumerHelocChargeLiabilityId(binding.liabilityId);
  const recognitionKey = `${proposal.interestClaimId}/recognize`;
  const claim = { claimId: claimId(proposal.interestClaimId), recognitionId: recognitionId(recognitionKey) };
  const traceRefs = consumerDebtTraceRefs(binding.liabilityId, line.source.ruleSnapshotId);
  const recognition = charge.isZero() ? undefined : createAccountingTransaction({ id: accountingTransactionId(recognitionKey),
    type: "heloc_interest", date: effectiveAt, traceRefs, legs: [createAccountingLeg({ type: "expense", posting: "debit", amount: charge }),
      createAccountingLeg({ type: "liability", posting: "credit", entityId: chargeLiabilityId, amount: charge })] });
  const debit = proposal.gross_due.isZero() || !payment || payment.status === "scheduled" || !payment.authorization ? undefined :
    createAccountingTransaction({ id: accountingTransactionId(`heloc-service-posting:${payment.operationId}`), type: "heloc_service", date: effectiveAt, traceRefs,
      legs: [...(principal.isPositive() ? [createAccountingLeg({ type: "liability", posting: "debit", entityId: liabilityId, amount: principal })] : []),
        ...(charge.isPositive() ? [createAccountingLeg({ type: "liability", posting: "debit", entityId: chargeLiabilityId, amount: charge })] : []),
        createAccountingLeg({ type: "cash", posting: "credit", accountId: bankId, amount: proposal.gross_due, cashFlowClass: "operating" })] });
  return { source, effectiveAt, independent, separate, service: { proposal, liabilityId, chargeLiabilityId, bankId, claim, recognition, debit, payment } };
}

/** The publisher's opening checkpoint is conditional until each included
 * movement matches the actual sparse principal journal, with no omissions. */
const legacyPrincipalMatches = new WeakMap<object, string>();
function actualPrincipalHistory(state: AuthoritativeState, selected: NonNullable<ReturnType<typeof serviceOriginal>>,
  query: ConsumerDebtOriginalQuery): boolean {
  if (!selected.service) return false;
  const { liabilityId } = selected.service;
  const original = selected.source.original;
  if (original.version === "b1-heloc-obligation-document/v2") return actualCompactPrincipalHistory({
    count: postedHelocPrincipalCount(state, liabilityId),
    balance: state.liabilities[liabilityId]!.balance,
    prefix: count => postedHelocPrincipalPrefix(state, liabilityId, count),
    posting: id => state.d2PostedTransactions?.[id],
  }, original, query);
  const { history } = original.request.checkpoint;
  const count = postedHelocPrincipalCount(state, liabilityId);
  if (history.length !== count) return false;
  if (count === 0) return true;
  const prefix = postedHelocPrincipalPrefix(state, liabilityId, count);
  const key = `${helocPrincipalGenesis(query.binding)}:${selected.source.digest}`;
  if (prefix !== undefined && legacyPrincipalMatches.get(prefix) === key) return true;
  const seen = new Set<string>();
  const valid = history.every(row => {
    measureHelocPrincipalHistory(state, { consumerHelocLegacyPrincipalRowsValidated: 1 });
    if (seen.has(row.postingId)) return false;
    seen.add(row.postingId);
    const proof = state.d2PostedTransactions?.[accountingTransactionId(row.postingId)];
    if (proof?.registration.kind !== "consumer_debt_original") return false;
    const { evidence } = proof.registration;
    if (evidence.liabilityId !== liabilityId || evidence.query.binding.issuerId !== query.binding.issuerId ||
        evidence.query.binding.issuerAccountId !== query.binding.issuerAccountId || evidence.issuerAuthorizationId !== row.authorizationId ||
        evidence.eventId !== row.operationId || proof.transaction.date.slice(0, 10) !== row.effectiveAt) return false;
    const principalLeg = proof.transaction.legs.find(leg => leg.type === "liability" && leg.entityId === liabilityId);
    const cashLeg = proof.transaction.legs.find(leg => leg.type === "cash");
    const interest = evidence.helocServiceAllocation?.interest ?? Money.zero(USD);
    const fee = evidence.helocServiceAllocation?.fee ?? Money.zero(USD);
    return principalLeg?.posting === (row.kind === "draw" ? "credit" : "debit") && principalLeg.amount.equals(row.principal) &&
      row.interest.equals(interest) && cashLeg?.amount.equals(row.cash.plus(fee)) === true;
  });
  if (valid && prefix !== undefined) legacyPrincipalMatches.set(prefix, key);
  return valid;
}

function actualCompactPrincipalHistory(history: HelocPrincipalHistoryView, original: CompactConsumerHelocObligationOriginal,
  query: ConsumerDebtOriginalQuery): boolean {
  const { binding } = query;
  const { checkpoint, line } = original.request;
  const { count, commitment, originalPrincipal, closingPrincipal, originalAt, closingAt } = checkpoint;
  const genesis = helocPrincipalGenesis(binding);
  const boundary = original.phase === "interest_only_draw" ? original.effectiveAt : instant(`${closingAt}T00:00:00.000Z`);
  if (count !== history.count || !history.balance.equals(closingPrincipal) ||
      originalAt !== line.openedAt || !helocServiceSourceCovers(line, checkpoint.originalSource, originalAt) ||
      !helocServiceSourceCovers(line, checkpoint.source, closingAt) ||
      !originalPrincipal.currency.equals(USD) || originalPrincipal.isNegative() || !originalPrincipal.amount.fitsScale(USD.minorUnitScale) ||
      originalPrincipal.compare(line.creditLimit) > 0) return false;
  const prefix = history.prefix(count);
  if (count === 0 ? commitment !== genesis || !originalPrincipal.equals(closingPrincipal) :
    !prefix?.valid || prefix.genesis !== genesis || prefix.commitment !== commitment ||
    prefix.run.scenarioId !== query.run.scenarioId || (prefix.date >= query.run.simulationStart && !sameHelocPrincipalRun(prefix.run, query.run)) ||
    prefix.date > boundary || prefix.firstDate.slice(0, 10) < originalAt ||
    !prefix.original.equals(originalPrincipal) || !prefix.balance.equals(closingPrincipal) || prefix.peak.compare(line.creditLimit) > 0 ||
    (prefix.firstDraw !== undefined && prefix.firstDraw.slice(0, 10) < line.drawWindow.start) ||
    (prefix.lastDraw !== undefined && (prefix.lastDraw.slice(0, 10) >= line.drawWindow.endExclusive ||
      prefix.lastDraw.slice(0, 10) >= line.closedAt || line.revokedAt !== null && prefix.lastDraw.slice(0, 10) >= line.revokedAt))) return false;
  if (original.phase !== "interest_only_draw") return true;
  const movements = proposeHeloc(line).proposals[0]?.movements;
  if (!movements || movements.length > count) return false;
  const before = count - movements.length;
  const opening = history.prefix(before);
  return (opening?.balance ?? originalPrincipal).equals(line.openingPrincipal) &&
    (opening === undefined || opening.date.slice(0, 10) < line.period.start) &&
    movements.every((movement, index) => {
      const prior = history.prefix(before + index + 1);
      const proof = prior && history.posting(prior.transactionId);
      if (proof?.registration.kind !== "consumer_debt_original") return false;
      const principal = proof.transaction.legs.find(leg => leg.type === "liability" && leg.entityId === binding.liabilityId);
      return proof.registration.evidence.eventId === movement.operationId &&
        proof.registration.evidence.issuerAuthorizationId === movement.authorizationId &&
        proof.transaction.date.slice(0, 10) === movement.effectiveAt &&
        principal?.posting === (movement.kind === "draw" ? "credit" : "debit") &&
        principal.amount.equals(movement.kind === "draw" ? movement.liabilityDelta : movement.liabilityDelta.negated());
    });
}

function bank(query: ConsumerDebtOriginalQuery, eventId: string, amount: Money) {
  const { binding, run, eventAt } = query;
  const answer = qualifyConsumerDebtBank(binding, run, { runId: run.runId, asOf: run.asOf, dataCutoff: run.dataCutoff, eventId,
    eventAt, direction: "debit", householdId: domainId("household", binding.householdId), personId: domainId("person", binding.personId),
    bankAccountId: domainId("account", binding.bankAccountId) }, amount);
  if (answer.kind !== "qualified") return undefined;
  return { dependsOn: answer.dependsOn, proof: { digest: answer.inventoryDigest, authorizationId: answer.authorizationId,
    accountKind: answer.pin.accountKind, ownerId: answer.pin.personOwnerId ?? binding.householdId } satisfies NonNullable<ConsumerDebtPostingEvidence["bank"]> };
}

function proof(query: ConsumerDebtOriginalQuery, selected: NonNullable<ReturnType<typeof serviceOriginal>>, role: "original" | "settlement"):
  ConsumerDebtPostingEvidence | undefined {
  const service = selected.service;
  if (!service) return undefined;
  const { recognition, claim, liabilityId, chargeLiabilityId, proposal, payment } = service;
  const compact = selected.source.original.version === "b1-heloc-obligation-document/v2" ? selected.source.original.request.checkpoint : undefined;
  const base = { version: compact !== undefined ? "b1-debt-posting/v3" as const : selected.separate ? "b1-debt-posting/v2" as const : "b1-debt-posting/v1" as const,
    query, issuerDigest: selected.source.digest, role, liabilityId,
    ...(compact === undefined ? {} : { helocPrincipalPrefix: { count: compact.count, commitment: compact.commitment },
      helocServiceClaimId: proposal.claimId }),
    balanceBefore: proposal.finalBalanceIntent.opening };
  if (role === "original") return recognition && { ...base, eventId: recognition.id, chargeLiabilityId, claim };
  if (!service.debit || !payment?.authorization) return undefined;
  const authority = bank(query, payment.operationId, proposal.gross_due)?.proof;
  return authority && { ...base, ...(selected.independent ? { issuerDigest: selected.independent.digest, obligationDigest: selected.source.digest } : {}),
    eventId: payment.operationId, issuerAuthorizationId: payment.authorization.authorizationId, bank: authority,
    ...(compact !== undefined && payment.funding ? { helocFundingId: payment.funding.fundingId } : {}),
    helocServiceAllocation: { interest: proposal.interest_due, fee: proposal.fees_due },
    ...(recognition === undefined ? { principalSettlementId: settlementId(`heloc-service-posting:${payment.operationId}`) } : { chargeLiabilityId, priorTransactionId: recognition.id,
      claim: { ...claim, settlementId: settlementId(`heloc-service-posting:${payment.operationId}`) } }) };
}

export function qualifyHelocServicePosting(evidence: ConsumerDebtPostingEvidence, transaction: AccountingTransaction,
  opening?: AuthoritativeState, principalHistory?: HelocPrincipalHistoryView) {
  const selected = serviceOriginal(evidence.query, evidence.role === "settlement");
  if (!selected?.service ||
      (opening !== undefined && !actualPrincipalHistory(opening, selected, evidence.query)) ||
      (principalHistory !== undefined && (selected.source.original.version !== "b1-heloc-obligation-document/v2" ||
        !actualCompactPrincipalHistory(principalHistory, selected.source.original, evidence.query)))) return false;
  if (!same(evidence.role === "original" ? selected.service.recognition : selected.service.debit, transaction) ||
      !same(proof(evidence.query, selected, evidence.role), evidence)) return false;
  return { serviceClaimId: selected.service.proposal.claimId,
    fundingId: evidence.role === "settlement" ? selected.service.payment?.funding?.fundingId : undefined };
}

const incomplete = (id: string, message: string) => incompleteConsumerDebt(id, "B1_HELOC_S7_INCOMPLETE", message);

export function prepareConsumerHelocService(query: ConsumerDebtOriginalQuery, period: Period, tier: "summary" | "detail") {
  const selected = serviceOriginal(query);
  const operations: ReturnType<HouseholdKernelParticipant["prepare"]>["operations"][number][] = [];
  const { binding, run } = query;
  if (selected && (selected.effectiveAt < period.start || selected.effectiveAt >= period.end))
    rejectConsumerDebtSource("HELOC installment effective instant lies outside its selected period");
  operations.push({ descriptor: { id: `b1:heloc-service:coverage:${binding.liabilityId}:${period.start}`, domain: "liabilities",
    operationClass: "liabilities:heloc_coverage", sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
  execute: candidate => {
    if (readObservedIssuer(query, document)?.digest !== selected?.source.digest)
      rejectConsumerDebtSource("HELOC installment original changed after preparation");
    return { ...candidate, facts: selected !== undefined && selected.service === undefined
      ? incomplete(binding.liabilityId, "Independent HELOC installment evidence is incomplete.") : {} };
  } });
  if (!selected?.service) return { operations, covered: false };
  const { service, effectiveAt } = selected;
  const serviceEvent = consumerDebtOriginalQuery(binding, run, effectiveAt, undefined, "heloc_service");
  const original = selected.source.original;
  const principalDependencies = original.version === "b1-heloc-obligation-document/v2" ?
    (original.phase === "interest_only_draw" ? original.request.line.events.filter(row => row.effectiveAt >= period.start.slice(0, 10))
      .map(row => row.operationId) : []) :
    original.request.checkpoint.history.filter(row =>
      row.effectiveAt >= period.start.slice(0, 10) && row.effectiveAt <= effectiveAt.slice(0, 10) &&
      row.postingId === row.operationId).map(row => row.postingId);
  const checkCompact = (state: AuthoritativeState) => {
    if (original.version === "b1-heloc-obligation-document/v2" && !actualPrincipalHistory(state, selected, serviceEvent))
      rejectConsumerDebtSource("HELOC installment does not match the actual canonical principal prefix");
  };
  if (service.recognition) {
    const transaction = service.recognition;
    operations.push({ descriptor: { id: transaction.id, sequencingInstant: effectiveAt, domain: "liabilities", operationClass: "liabilities:heloc_interest",
      dependsOn: principalDependencies, resourceAccesses: [], traceRefs: transaction.traceRefs ?? [] },
    execute: candidate => {
      if (readObservedIssuer(serviceEvent, document)?.digest !== selected.source.digest)
        rejectConsumerDebtSource("HELOC charge original is unavailable or changed at recognition");
      applyConsumerDebtPosting(candidate.state, transaction, proof(serviceEvent, selected, "original")!);
      return { ...candidate, facts: consumerDebtJournalFacts(transaction, tier) };
    } });
  }
  const debit = service.debit;
  if (service.proposal.gross_due.isZero()) {
    if (original.version === "b1-heloc-obligation-document/v2") operations.push({
      descriptor: { id: `b1:heloc-service:zero:${service.proposal.claimId}`, domain: "liabilities", operationClass: "liabilities:heloc_coverage",
        sequencingInstant: effectiveAt, dependsOn: principalDependencies, resourceAccesses: [], traceRefs: [] },
      execute: candidate => { checkCompact(candidate.state); return { ...candidate, facts: {} }; },
    });
    return { operations, covered: true };
  }
  const paymentId = service.payment?.operationId;
  const paymentPurpose = selected.separate ? "heloc_payment" : "heloc_service";
  const event = consumerDebtOriginalQuery(binding, run, effectiveAt, paymentId === undefined ? undefined :
    { eventId: paymentId, direction: "debit" }, paymentPurpose);
  const preparedBank = debit === undefined || paymentId === undefined ? undefined : bank(event, paymentId, service.proposal.gross_due);
  operations.push({ descriptor: markConsumerDebtWork({ id: debit?.id ?? `b1:heloc-service:unfunded:${service.proposal.claimId}`,
    sequencingInstant: effectiveAt, domain: "liabilities", operationClass: "liabilities:heloc_service",
    dependsOn: [...new Set([...(service.recognition === undefined ? principalDependencies : [service.recognition.id]), ...(preparedBank?.dependsOn ?? [])])],
    traceRefs: debit?.traceRefs ?? [],
    resourceAccesses: preparedBank === undefined ? [] : [{ kind: "account_cash", accountId: service.bankId, mode: "consume" }] }),
  execute: candidate => {
    if (service.recognition === undefined && debit === undefined) checkCompact(candidate.state);
    if (readObservedIssuer(serviceEvent, document)?.digest !== selected.source.digest)
      rejectConsumerDebtSource("HELOC installment original is unavailable or changed at service");
    if (selected.separate && readObservedIssuer(event, paymentDocument)?.digest !== selected.independent?.digest)
      rejectConsumerDebtSource("Independent HELOC payment changed after preparation");
    const selectedBank = debit === undefined || paymentId === undefined ? undefined : bank(event, paymentId, service.proposal.gross_due);
    if (!same(preparedBank, selectedBank)) rejectConsumerDebtSource("BANK authorization or sequencing changed after HELOC service preparation");
    const evidence = debit === undefined ? undefined : proof(event, selected, "settlement");
    if (!debit || !evidence || candidate.state.accounts[service.bankId]!.cash.compare(service.proposal.gross_due) < 0) {
      if (service.recognition === undefined) checkCompact(candidate.state);
      return { ...candidate, facts: incomplete(binding.liabilityId, "HELOC installment is unpaid because actual funding or BANK debit authority is unavailable.") };
    }
    applyConsumerDebtPosting(candidate.state, debit, evidence);
    return { ...candidate, facts: consumerDebtJournalFacts(debit, tier) };
  } });
  return { operations, covered: true };
}
