import { accountingTransactionId, createAccountingLeg, createAccountingTransaction } from "../../../../accounting/index.js";
import { domainId } from "../../../../identity/index.js";
import { claimId, recognitionId, settlementId } from "../../../../semantics/identity.js";
import { applyConsumerDebtPosting, registerConsumerDebtPostingAuthority, registerHouseholdCallbackOwner,
  type AuthoritativeState, type ConsumerDebtPostingEvidence } from "../../../../state/index.js";
import { instant, subtractMilliseconds, type Instant } from "../../../../time/index.js";
import { Money, USD } from "../../../../values/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { markConsumerDebtWork } from "../../../intraperiodScheduler.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { cardPostingRecognitionId, proposeCreditCardRecognition, proposeCreditCardStatements, subtractCardPayment, type CardPosting,
  type CreditCardStatement, type CreditCardStatementOriginal, type PaymentSplit, type StatementCharge } from "../../debt/revolving/index.js";
import { qualifyConsumerDebtBank } from "./bank.js";
import { assertConsumerDebtRun, consumerDebtJournalFacts, consumerDebtPreparation, consumerDebtTraceRefs, incompleteConsumerDebt, readObservedIssuer,
  sameConsumerDebtData as same, type ConsumerDebtParticipantConfiguration } from "./execution.js";
import { consumerCardOriginalCodec, consumerDebtOriginalQuery, legacyConsumerCardOriginalCodec, rejectConsumerDebtSource, type ConsumerDebtOriginalQuery } from "./references.js";

export interface ConsumerCardCycleOriginal {
  readonly version: "b1-card-cycle-document/v1";
  readonly statement: CreditCardStatementOriginal;
  readonly postingInstants: readonly { readonly postingId: string; readonly effectiveAt: Instant }[];
  readonly postedPayments?: readonly { readonly postingId: string; readonly paymentOperationId: string }[];
}

/** An independently observed payment is addressed separately from its cycle. */
export interface ConsumerCardPaymentOriginal {
  readonly version: "b1-card-payment-document/v1";
  readonly statementEventAt: Instant;
  readonly statementId: string;
  readonly effectiveAt: Instant;
  readonly issuerAuthorizationId: string;
  readonly payment: CreditCardStatement["payment"];
  readonly allocationPolicy: CreditCardStatement["allocationPolicy"];
  readonly authorizedAllocation: PaymentSplit;
  readonly chargeAllocations?: readonly { readonly postingId: string; readonly component: "interest" | "fees"; readonly amount: Money }[];
}

type OriginalPosting = CardPosting |
  (StatementCharge & { readonly kind: "interest" | "ordinary_fee" });

const midnight = (day: string) => instant(`${day}T00:00:00.000Z`);
const ownedParticipants = new WeakSet<object>();
const owns = (participant: object) => ownedParticipants.has(participant);
registerHouseholdCallbackOwner("b1_card_original", owns);

function document(value: unknown): value is ConsumerCardCycleOriginal {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<ConsumerCardCycleOriginal>;
  return row.version === "b1-card-cycle-document/v1" && row.statement !== undefined && row.statement !== null &&
    typeof row.statement === "object" && Array.isArray(row.postingInstants);
}

function paymentDocument(value: unknown): value is ConsumerCardPaymentOriginal {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<ConsumerCardPaymentOriginal>;
  return row.version === "b1-card-payment-document/v1" && row.payment != null && row.allocationPolicy != null &&
    row.authorizedAllocation != null && typeof row.issuerAuthorizationId === "string" && row.issuerAuthorizationId.length > 0;
}

function amountsAndPostings(query: ConsumerDebtOriginalQuery) {
  const source = readObservedIssuer(query, document);
  if (!source) return undefined;
  const { binding, eventAt } = query;
  const { statement, postingInstants, postedPayments } = source.original;
  if (binding.family !== "credit_card" || statement.householdId !== binding.householdId || statement.personId !== binding.personId ||
      statement.issuerId !== binding.issuerId || statement.cardAccountId !== binding.issuerAccountId ||
      !statement.currency.equals(USD) ||
      eventAt < midnight(statement.cycle.start) || eventAt >= midnight(statement.cycle.endExclusive))
    rejectConsumerDebtSource("Card original conflicts with the canonical account, parties, currency or cycle");
  const proposal = proposeCreditCardRecognition({ period: statement.cycle, cards: [statement] }).proposals[0];
  if (!proposal) return { source, statement };
  const activity = [...statement.transactions, ...statement.charges] as OriginalPosting[];
  const dates = new Map(postingInstants.map(row => [row.postingId, row.effectiveAt]));
  if (dates.size !== activity.length || dates.size !== postingInstants.length || activity.some(row => {
    const date = dates.get(row.postingId);
    return date === undefined || instant(date) !== date || date.slice(0, 10) !== row.effectiveAt;
  })) rejectConsumerDebtSource("Issuer cycle must cover each posting with an exact instant");
  activity.sort((left, right) => left.effectiveAt.localeCompare(right.effectiveAt) || left.sequence - right.sequence);
  const openingBalance = statement.openingPrincipal.plus(statement.openingCharges?.interest ?? Money.zero(USD))
    .plus(statement.openingCharges?.fees ?? Money.zero(USD));
  let balance = openingBalance;
  let priorInstant: Instant | undefined;
  let previousWorkId: string | undefined;
  const paymentOperations = new Map(postedPayments?.map(row => [row.postingId, row.paymentOperationId]));
  if (paymentOperations.size !== (postedPayments?.length ?? 0) || paymentOperations.size !== activity.filter(row => row.kind === "payment").length)
    rejectConsumerDebtSource("Every observed card payment must name its separate canonical settlement operation");
  const payments: { readonly transactionId: ReturnType<typeof accountingTransactionId>; readonly date: Instant;
    readonly allocation: PaymentSplit; readonly amount: Money; readonly predecessor: string | undefined }[] = [];
  const postings = activity.flatMap(posting => {
    const date = dates.get(posting.postingId)!;
    if (priorInstant !== undefined && priorInstant > date) rejectConsumerDebtSource("Issuer posting instants contradict its sequence");
    priorInstant = date;
    const balanceBefore = balance;
    const predecessor = previousWorkId;
    if (posting.kind === "payment") {
      const operation = paymentOperations.get(posting.postingId);
      if (!operation) rejectConsumerDebtSource("Observed card cycle payment lacks a separate canonical settlement identity");
      balance = balance.minus(posting.amount);
      if (posting.amount.isPositive()) {
        const transactionId = accountingTransactionId(`issuer-card-payment:${operation}`);
        payments.push({ transactionId, date, allocation: posting.allocation, amount: posting.amount, predecessor });
        previousWorkId = `b1:card:observe:${transactionId}`;
      }
      return [];
    }
    const refund = posting.kind === "refund";
    balance = refund ? balance.minus(posting.amount) : balance.plus(posting.amount);
    const id = cardPostingRecognitionId(statement, posting.postingId);
    const claim = posting.kind === "interest" || posting.kind === "ordinary_fee"
      ? { claimId: claimId(`issuer-card-charge:${id}`), recognitionId: recognitionId(id) } : undefined;
    const traceRefs = consumerDebtTraceRefs(binding.liabilityId, posting.source.ruleSnapshotId);
    const transaction = posting.amount.isZero() ? undefined : createAccountingTransaction({ id: accountingTransactionId(id),
      type: refund ? "issuer_card_expense_reversal" : "issuer_card_charge", date, traceRefs,
      legs: [createAccountingLeg({ type: "expense", posting: refund ? "credit" : "debit", amount: posting.amount }),
        createAccountingLeg({ type: "liability", posting: refund ? "debit" : "credit", amount: posting.amount,
          entityId: domainId("liability", binding.liabilityId) })] });
    if (transaction) previousWorkId = transaction.id;
    return [{ posting, date, balanceBefore, id, transaction, claim, predecessor,
      priorTransactionId: refund && posting.originalPurchasePostingId !== undefined
        ? accountingTransactionId(cardPostingRecognitionId(statement, posting.originalPurchasePostingId)) : undefined }];
  });
  return { source, statement, proposal, openingBalance, postings, payments };
}

type ObservedPayment = NonNullable<NonNullable<ReturnType<typeof amountsAndPostings>>["payments"]>[number];

function requireObservedPayment(state: AuthoritativeState, liabilityId: string, observed: ObservedPayment): void {
  const proof = state.d2PostedTransactions?.[observed.transactionId];
  if (proof?.registration.kind !== "consumer_debt_original" || proof.registration.role !== "settlement" ||
      proof.registration.evidence.liabilityId !== liabilityId || proof.transaction.date !== observed.date ||
      !same(proof.registration.evidence.cardPaymentAllocation, observed.allocation) ||
      !proof.transaction.legs.find(leg => leg.type === "cash" && leg.posting === "credit")?.amount.equals(observed.amount))
    rejectConsumerDebtSource("Observed card cycle payment lacks matching actually funded journal and allocation");
}

function sameComponents(actual: PaymentSplit, expected: PaymentSplit): boolean {
  return actual.principal.equals(expected.principal) && actual.interest.equals(expected.interest) && actual.fees.equals(expected.fees);
}

function cardService(query: ConsumerDebtOriginalQuery, preparedCycles?: Map<Instant, ReturnType<typeof amountsAndPostings>>) {
  const source = readObservedIssuer(query, paymentDocument);
  if (!source) return undefined;
  const { binding, run } = query;
  const { statementEventAt, statementId, effectiveAt, payment, allocationPolicy, issuerAuthorizationId, authorizedAllocation } = source.original;
  if (instant(effectiveAt) !== effectiveAt || effectiveAt.slice(0, 10) !== payment.effectiveAt ||
      statementEventAt >= effectiveAt || payment.sourceAccountId !== binding.bankAccountId)
    rejectConsumerDebtSource("Issuer payment conflicts with the selected original statement or BANK account");
  const statementQuery = consumerDebtOriginalQuery(binding, run, statementEventAt);
  const original = preparedCycles?.has(statementEventAt) ? preparedCycles.get(statementEventAt) : amountsAndPostings(statementQuery);
  preparedCycles?.set(statementEventAt, original);
  if (!original?.proposal || !original.postings) return { source, effectiveAt };
  if (original.statement.statementId !== statementId) rejectConsumerDebtSource("Issuer payment names a different original statement");
  const statement = { ...original.statement, payment, allocationPolicy };
  const proposal = proposeCreditCardStatements({ period: statement.cycle, cards: [statement] }).proposals[0];
  if (!proposal) return { source, effectiveAt };
  if (!same(proposal.potentialAllocation, authorizedAllocation))
    rejectConsumerDebtSource("Issuer authorized allocation differs from the rederived payment");
  const gross = proposal.potentialPayment;
  if (gross.isZero()) return { source, effectiveAt, proposal };
  const { chargeAllocations } = source.original;
  const chargeRows = [...(chargeAllocations ?? [])];
  for (const component of ["interest", "fees"] as const) {
    const amount = authorizedAllocation[component];
    if (chargeAllocations === undefined && amount.isPositive()) {
      const kind = component === "interest" ? "interest" : "ordinary_fee";
      const originals = original.postings.filter(row => row.claim && row.transaction && row.posting.kind === kind);
      if (originals.length !== 1 || originals[0]!.posting.amount.compare(amount) < 0 ||
          original.statement.openingCharges?.[component].isPositive()) return { source, effectiveAt, proposal };
      chargeRows.push({ postingId: originals[0]!.posting.postingId, component, amount });
    }
    const total = chargeRows.filter(row => row.component === component).reduce((sum, row) => sum.plus(row.amount), Money.zero(USD));
    if (!total.equals(amount)) rejectConsumerDebtSource("Issuer itemized charge allocation does not match its component total");
  }
  if (new Set(chargeRows.map(row => row.postingId)).size !== chargeRows.length || chargeRows.some(row =>
    !["interest", "fees"].includes(row.component) || !row.amount.isPositive() || !row.amount.amount.fitsScale(USD.minorUnitScale)))
    rejectConsumerDebtSource("Issuer charge allocations require distinct positive exact-cent postings");
  const eventId = payment.operationId;
  const bankId = domainId("account", binding.bankAccountId), liabilityId = domainId("liability", binding.liabilityId);
  const transaction = createAccountingTransaction({ id: accountingTransactionId(`issuer-card-payment:${eventId}`),
    type: "funded_card_payment", date: effectiveAt, traceRefs: consumerDebtTraceRefs(binding.liabilityId, payment.source.ruleSnapshotId),
    legs: [createAccountingLeg({ type: "liability", posting: "debit", entityId: liabilityId, amount: gross }),
      createAccountingLeg({ type: "cash", posting: "credit", accountId: bankId, amount: gross, cashFlowClass: "operating" })] });
  const settledId = settlementId(`issuer-card-payment:${eventId}`);
  const charges = chargeRows.sort((a, b) => a.postingId.localeCompare(b.postingId)).map(row => {
    const recognition = cardPostingRecognitionId(statement, row.postingId);
    return { claimId: claimId(`issuer-card-charge:${recognition}`), recognitionId: recognitionId(recognition),
      settlementId: settlementId(`issuer-card-payment:${JSON.stringify([eventId, row.postingId])}`), settledAmount: row.amount };
  });
  const originals = original.postings.flatMap(row => row.transaction === undefined ? [] : [row.transaction]);
  return { source, effectiveAt, proposal, statementId, service: { eventId, issuerAuthorizationId, bankId, liabilityId, statementDigest: original.source.digest,
    charges, chargeRows, settledId, transaction, gross, originals, payments: original.payments ?? [], allocation: authorizedAllocation } };
}

function paymentBank(query: ConsumerDebtOriginalQuery, eventId: string, amount: Money) {
  const { binding, run, eventAt } = query;
  const bank = qualifyConsumerDebtBank(binding, run, { runId: run.runId, asOf: run.asOf, dataCutoff: run.dataCutoff, eventId,
    eventAt, direction: "debit", householdId: domainId("household", binding.householdId), personId: domainId("person", binding.personId),
    bankAccountId: domainId("account", binding.bankAccountId) }, amount);
  if (bank.kind !== "qualified") return undefined;
  return { dependsOn: bank.dependsOn, proof: { digest: bank.inventoryDigest, authorizationId: bank.authorizationId,
    accountKind: bank.pin.accountKind, ownerId: bank.pin.personOwnerId ?? binding.householdId } satisfies NonNullable<ConsumerDebtPostingEvidence["bank"]> };
}

function assertCardPostingHistory(opening: AuthoritativeState, originals: readonly import("../../../../accounting/index.js").AccountingTransaction[]): void {
  for (const tx of originals) {
    const proof = opening.d2PostedTransactions?.[tx.id];
    if (proof?.registration.kind !== "consumer_debt_original" || !same(proof.transaction, tx))
      rejectConsumerDebtSource("Issuer payment requires the actual prior charge and activity journals");
  }
}

registerConsumerDebtPostingAuthority("credit_card", (evidence, transaction, opening) => {
  if (evidence.helocServiceAllocation !== undefined || evidence.chargeLiabilityId !== undefined) return false;
  if (evidence.role === "settlement") {
    if (evidence.query.issuerPurpose !== "card_payment" || evidence.cardRecognition !== undefined || evidence.bank === undefined) return false;
    const current = cardService(evidence.query);
    if (!current?.service || !current.proposal) return false;
    const service = current.service;
    if (opening !== undefined) {
      assertCardPostingHistory(opening, service.originals);
      for (const payment of service.payments) requireObservedPayment(opening, service.liabilityId, payment);
      for (const allocation of service.charges) {
        const proof = opening.d2PostedTransactions?.[accountingTransactionId(allocation.recognitionId)];
        const claim = opening.obligations[allocation.claimId];
        const original = proof?.registration.kind === "consumer_debt_original" ? proof.registration.evidence : undefined;
        const row = service.chargeRows.find(row => row.postingId === original?.eventId);
        if (original?.claim?.claimId !== allocation.claimId || !row || !claim ||
            claim.outstandingAmount.compare(allocation.settledAmount) < 0 || original.cardRecognition?.kind !==
            (row.component === "interest" ? "interest" : "ordinary_fee"))
          rejectConsumerDebtSource("Issuer allocation conflicts with the actual unsettled charge and its component");
      }
    }
    return current.source.digest === evidence.issuerDigest && same(service.transaction, transaction) &&
      service.eventId === evidence.eventId && service.issuerAuthorizationId === evidence.issuerAuthorizationId &&
      evidence.priorTransactionId === undefined && evidence.claim === undefined &&
      same(service.charges.length === 0 ? undefined : service.charges, evidence.cardChargeSettlements) &&
      same(service.allocation, evidence.cardPaymentAllocation) &&
      evidence.principalSettlementId === (service.charges.length === 0 ? service.settledId : undefined) &&
      current.proposal.statementLiability.equals(evidence.balanceBefore) && same(evidence.bank, paymentBank(evidence.query, service.eventId, service.gross)?.proof);
  }
  if (evidence.query.issuerPurpose !== undefined || evidence.principalSettlementId !== undefined || evidence.cardChargeSettlements !== undefined ||
      evidence.cardPaymentAllocation !== undefined) return false;
  const current = amountsAndPostings(evidence.query);
  if (!current?.postings || current.source.digest !== evidence.issuerDigest || evidence.role !== "original" ||
      evidence.bank !== undefined || evidence.issuerAuthorizationId !== undefined) return false;
  const posting = current.postings.find(row => row.posting.postingId === evidence.eventId);
  return posting !== undefined && posting.posting.recognition === "propose_expense" && same(posting.transaction, transaction) &&
    posting.balanceBefore.equals(evidence.balanceBefore) && posting.priorTransactionId === evidence.priorTransactionId &&
    same(evidence.claim, posting.claim) && same(evidence.cardRecognition, { kind: posting.posting.kind, id: recognitionId(posting.id) });
});

const incomplete = (id: string, message: string) => incompleteConsumerDebt(id, "B1_CARD_S7_INCOMPLETE", message);
const unpaidMinimum = (id: string, amount: Money) =>
  incomplete(id, `Issuer minimum unpaid amount is ${amount.amount.toString()} USD.`);

export function createConsumerCardOriginalParticipant(configuration: ConsumerDebtParticipantConfiguration): HouseholdKernelParticipant {
  return cardParticipant(configuration, consumerCardOriginalCodec);
}

function cardParticipant(configuration: ConsumerDebtParticipantConfiguration, codec: typeof consumerCardOriginalCodec | typeof legacyConsumerCardOriginalCodec):
  HouseholdKernelParticipant {
  const input = immutableConfiguration(configuration);
  const id = "b1_card_original";
  const minimumEvidence = codec === consumerCardOriginalCodec;
  const participant: HouseholdKernelParticipant = Object.freeze({ id, version: minimumEvidence ? "2" : "1", portableCodec: codec,
    economicInputs: input,
    prepare: consumerDebtPreparation((context, period, opening, _work, tier = "detail") => {
      const { run } = input;
      assertConsumerDebtRun(run, context, period);
      const operations: ReturnType<HouseholdKernelParticipant["prepare"]>["operations"][number][] = [];
      for (const binding of input.bindings) {
        const operationStart = operations.length;
        const query = consumerDebtOriginalQuery(binding, run, period.start);
        const selected = amountsAndPostings(query);
        const previousStart = new Date(period.start);
        previousStart.setUTCMonth(previousStart.getUTCMonth() - 1);
        const previousAt = instant(previousStart.toISOString());
        const previousQuery = previousAt < run.simulationStart ? undefined : consumerDebtOriginalQuery(binding, run, previousAt);
        const previous = previousQuery === undefined ? undefined : amountsAndPostings(previousQuery);
        const preparedCycles = new Map([[period.start, selected], ...(previousQuery === undefined ? [] : [[previousAt, previous] as const])]);
        const serviceQuery = consumerDebtOriginalQuery(binding, run, period.start, undefined, "card_payment");
        const payment = cardService(serviceQuery, preparedCycles);
        const previousServiceQuery = previousQuery === undefined ? undefined :
          consumerDebtOriginalQuery(binding, run, previousAt, undefined, "card_payment");
        const previousPayment = previousServiceQuery === undefined ? undefined : cardService(previousServiceQuery, preparedCycles);
        const postedCarry = previousPayment?.service && previousPayment.statementId === previous?.statement.statementId &&
          previousPayment.effectiveAt < period.start ? previousPayment.service : undefined;
        const postedCarryProof = postedCarry && opening.state.d2PostedTransactions?.[postedCarry.transaction.id];
        if (postedCarryProof !== undefined && (postedCarryProof.registration.kind !== "consumer_debt_original" ||
            postedCarryProof.registration.role !== "settlement" || !same(postedCarryProof.transaction, postedCarry?.transaction) ||
            !same(postedCarryProof.registration.evidence.cardPaymentAllocation, postedCarry?.allocation) ||
            postedCarryProof.registration.evidence.issuerDigest !== previousPayment?.source.digest))
          rejectConsumerDebtSource("Carried issuer payment differs from the actual canonical debit");
        if (selected && (midnight(selected.statement.cycle.start) !== period.start || midnight(selected.statement.cycle.endExclusive) !== period.end))
          rejectConsumerDebtSource("Issuer activity must cover the exact card period boundary");
        const liabilityId = domainId("liability", binding.liabilityId);
        operations.push({ descriptor: { id: `b1:card:coverage:${binding.liabilityId}:${period.start}`, domain: "liabilities",
          operationClass: "liabilities:issuer_card_coverage", sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
        execute: candidate => {
          if (readObservedIssuer(query, document)?.digest !== selected?.source.digest)
            rejectConsumerDebtSource("Issuer cycle changed after card preparation");
          if (readObservedIssuer(serviceQuery, paymentDocument)?.digest !== payment?.source.digest)
            rejectConsumerDebtSource("Issuer payment changed after card preparation");
          if (previousQuery !== undefined && readObservedIssuer(previousQuery, document)?.digest !== previous?.source.digest)
            rejectConsumerDebtSource("Prior issuer cycle changed after card preparation");
          if (previousServiceQuery !== undefined && readObservedIssuer(previousServiceQuery, paymentDocument)?.digest !== previousPayment?.source.digest)
            rejectConsumerDebtSource("Prior issuer payment changed after card preparation");
          const dueDay = previous?.proposal?.dueDate;
          const dueThisPeriod = dueDay !== undefined && dueDay >= period.start.slice(0, 10) && dueDay < period.end.slice(0, 10);
          const required = previous?.proposal?.requiredService;
          const eligiblePayment = payment?.service !== undefined && payment.statementId === previous?.statement.statementId &&
            dueDay !== undefined && payment.effectiveAt.slice(0, 10) <= dueDay;
          const credited = postedCarryProof === undefined ? Money.zero(USD) : postedCarry!.gross;
          const unpaid = required?.minus(credited);
          const missingMinimum = dueThisPeriod && !eligiblePayment && unpaid?.isPositive()
            ? unpaidMinimum(binding.liabilityId, unpaid) : undefined;
          const missingCycle = selected?.proposal === undefined
            ? incomplete(binding.liabilityId, "Independently authenticated card cycle evidence is unavailable or insufficient.") : undefined;
          const facts = missingCycle ?? missingMinimum;
          const stated = minimumEvidence && selected?.proposal !== undefined ? Object.freeze({
            stage: "statement" as const, liabilityId, statementId: selected.proposal.statementId, statementDigest: selected.source.digest,
            dueDate: selected.proposal.dueDate, required: selected.proposal.requiredService,
            credited: Money.zero(USD), unpaid: selected.proposal.requiredService, paymentTransactionIds: Object.freeze([]),
          }) : undefined;
          return { ...candidate, facts: { ...(facts === undefined ? {} : { ...facts,
            diagnostics: [...(missingCycle?.diagnostics ?? []), ...(missingMinimum?.diagnostics ?? [])] }),
            ...(stated === undefined ? {} : { issuerCardMinimum: stated }) } };
        } });
        if (payment && (payment.effectiveAt < period.start || payment.effectiveAt >= period.end))
          rejectConsumerDebtSource("Issuer payment effective instant lies outside its selected period");
        const due = previous?.proposal;
        const dueAt = due === undefined ? undefined : instant(`${due.dueDate}T23:59:59.999Z`);
        if (minimumEvidence && previous !== undefined && due !== undefined && dueAt !== undefined && dueAt >= period.start && dueAt < period.end) {
          const onTime = payment?.service && payment.statementId === due.statementId && payment.effectiveAt <= dueAt ? payment : undefined;
          const currentService = onTime?.service;
          const workId = currentService?.transaction.id;
          operations.push({ descriptor: { id: `b1:card:minimum:${binding.liabilityId}:${due.statementId}`,
            sequencingInstant: dueAt, domain: "liabilities", operationClass: "liabilities:issuer_card_coverage",
            dependsOn: workId === undefined ? [] : [workId], resourceAccesses: [], traceRefs: [] },
          execute: candidate => {
            if (readObservedIssuer(previousQuery!, document)?.digest !== previous.source.digest)
              rejectConsumerDebtSource("Issuer minimum changed before its actual due date");
            const proof = currentService === undefined ? undefined : candidate.state.d2PostedTransactions?.[currentService.transaction.id];
            if (proof !== undefined && (proof.registration.kind !== "consumer_debt_original" ||
                proof.registration.evidence.issuerDigest !== onTime?.source.digest || !same(currentService?.transaction, proof.transaction) ||
                !same(currentService?.allocation, proof.registration.evidence.cardPaymentAllocation)))
              rejectConsumerDebtSource("Issuer minimum payment does not match canonical settlement");
            const carried = postedCarryProof === undefined ? Money.zero(USD) : postedCarry!.gross;
            const paid = proof === undefined ? carried : carried.plus(currentService!.gross);
            const credited = paid.compare(due.requiredService) > 0 ? due.requiredService : paid;
            return { ...candidate, facts: { issuerCardMinimum: Object.freeze({ stage: "due", liabilityId, statementId: due.statementId,
              statementDigest: previous.source.digest, dueDate: due.dueDate, required: due.requiredService, credited,
              unpaid: due.requiredService.minus(credited),
              paymentTransactionIds: Object.freeze([...new Set([postedCarryProof?.transaction.id, proof?.transaction.id]
                .filter((id): id is NonNullable<typeof id> => id !== undefined))]) }) } };
          } });
        }
        if (payment?.service && payment.proposal) {
          const service = payment.service;
          const proposal = payment.proposal;
          const { transaction, eventId } = service;
          const event = consumerDebtOriginalQuery(binding, run, transaction.date, { eventId, direction: "debit" }, "card_payment");
          const preparedBank = paymentBank(event, eventId, service.gross);
          operations.push({ descriptor: markConsumerDebtWork({ id: transaction.id, domain: "liabilities", operationClass: "liabilities:issuer_card_payment",
            sequencingInstant: transaction.date, dependsOn: [...new Set([...service.originals.filter(tx => tx.date >= period.start).map(tx => tx.id),
              ...(preparedBank?.dependsOn ?? [])])],
            resourceAccesses: preparedBank === undefined ? [] : [{ kind: "account_cash", accountId: service.bankId, mode: "consume" }],
            traceRefs: transaction.traceRefs ?? [] }),
          execute: candidate => {
            if (cardService(event)?.source.digest !== payment.source.digest)
              rejectConsumerDebtSource("Independent issuer payment changed after card preparation");
            assertCardPostingHistory(candidate.state, service.originals);
            const selectedBank = paymentBank(event, eventId, service.gross);
            if (!same(selectedBank, preparedBank)) rejectConsumerDebtSource("BANK authorization or sequencing changed after card preparation");
            const bank = selectedBank?.proof;
            const paymentEvidence = (posted: boolean) => {
              const credited = posted ? proposal.requiredService.minus(proposal.minimumUnfunded) : Money.zero(USD);
              if (!minimumEvidence || due?.statementId === proposal.statementId && dueAt !== undefined && dueAt >= period.start && dueAt < period.end)
                return {};
              return { issuerCardMinimum: Object.freeze({ stage: "payment" as const, liabilityId, statementId: proposal.statementId,
                statementDigest: service.statementDigest, dueDate: proposal.dueDate, required: proposal.requiredService, credited,
                unpaid: proposal.requiredService.minus(credited), paymentTransactionIds: Object.freeze(posted ? [transaction.id] : []) }) };
            };
            if (!bank || candidate.state.accounts[service.bankId]!.cash.compare(service.gross) < 0)
              return { ...candidate, facts: { ...(proposal.requiredService.isPositive()
                ? unpaidMinimum(binding.liabilityId, proposal.requiredService)
                : incomplete(binding.liabilityId, "Independently authorized issuer payment was unposted.")), ...paymentEvidence(false) } };
            applyConsumerDebtPosting(candidate.state, transaction, { version: "b1-debt-posting/v1", query: event, issuerDigest: payment.source.digest,
              issuerAuthorizationId: service.issuerAuthorizationId, eventId, liabilityId, balanceBefore: proposal.statementLiability,
              bank, role: "settlement", cardPaymentAllocation: service.allocation, ...(service.charges.length === 0 ? { principalSettlementId: service.settledId }
                : { cardChargeSettlements: service.charges }) });
            return { ...candidate, facts: { ...consumerDebtJournalFacts(transaction, tier), ...paymentEvidence(true), ...(proposal.minimumUnfunded.isPositive()
              ? unpaidMinimum(binding.liabilityId, proposal.minimumUnfunded) : {}) } };
          } });
        }
        if (!selected?.postings) continue;
        let boundaryPaymentWork: string | undefined;
        let boundaryPaymentAmount = Money.zero(USD);
        if (previous?.proposal && previous.statement.cycle.endExclusive === selected.statement.cycle.start) {
          const priorComponents = previous.proposal.statementComponents;
          const carried = postedCarryProof === undefined ? priorComponents : subtractCardPayment(priorComponents, postedCarry!.allocation);
          const nextComponents = { principal: selected.statement.openingPrincipal,
            interest: selected.statement.openingCharges?.interest ?? Money.zero(USD),
            fees: selected.statement.openingCharges?.fees ?? Money.zero(USD) };
          if (!sameComponents(nextComponents, carried)) {
            const boundaryService = payment?.statementId === previous.statement.statementId && payment.effectiveAt === period.start
              ? payment.service : undefined;
            if (!boundaryService || !sameComponents(nextComponents, subtractCardPayment(carried, boundaryService.allocation)) ||
                selected.payments?.some(row => row.transactionId === boundaryService.transaction.id))
              rejectConsumerDebtSource("Successive issuer cycles must preserve principal and each unpaid charge component");
            boundaryPaymentAmount = boundaryService.gross;
            boundaryPaymentWork = `b1:card:carry:${binding.liabilityId}:${period.start}`;
            operations.push({ descriptor: { id: boundaryPaymentWork, domain: "liabilities", operationClass: "liabilities:issuer_card_coverage",
              sequencingInstant: period.start, dependsOn: [boundaryService.transaction.id], resourceAccesses: [], traceRefs: [] },
            execute: candidate => {
              requireObservedPayment(candidate.state, liabilityId, { transactionId: boundaryService.transaction.id, date: period.start,
                allocation: boundaryService.allocation, amount: boundaryService.gross, predecessor: undefined });
              if (!candidate.state.liabilities[liabilityId]?.balance.equals(selected.openingBalance!))
                rejectConsumerDebtSource("Issuer cutoff payment does not reconcile to the canonical opening components");
              return { ...candidate, facts: {} };
            } });
          }
        }
        const observedAtOpening = selected.postings.filter(row => row.transaction && row.posting.recognition === "already_recognized");
        const prefix = selected.postings.filter(row => row.transaction).slice(0, observedAtOpening.length);
        if (prefix.some((row, index) => row !== observedAtOpening[index]) || boundaryPaymentWork !== undefined && observedAtOpening.length > 0)
          rejectConsumerDebtSource("Observed card journals must form a prefix of the selected cycle");
        const openingBalance = observedAtOpening.reduce((balance, row) => row.posting.kind === "refund"
          ? balance.minus(row.posting.amount) : balance.plus(row.posting.amount), selected.openingBalance!);
        if (!opening.state.liabilities[liabilityId]?.balance.equals(openingBalance.plus(boundaryPaymentAmount)))
          rejectConsumerDebtSource("Issuer cycle opening liability differs from the canonical balance");
        for (const observed of selected.payments ?? []) {
          operations.push({ descriptor: { id: `b1:card:observe:${observed.transactionId}`, domain: "liabilities",
            operationClass: "liabilities:issuer_card_coverage", sequencingInstant: observed.date,
            dependsOn: [...(payment?.service?.transaction.id === observed.transactionId ? [observed.transactionId] : []),
              ...(boundaryPaymentWork === undefined ? [] : [boundaryPaymentWork]),
              ...(observed.predecessor === undefined ? [] : [observed.predecessor])], resourceAccesses: [], traceRefs: [] },
          execute: candidate => {
            requireObservedPayment(candidate.state, liabilityId, observed);
            return { ...candidate, facts: {} };
          } });
        }
        for (const row of selected.postings) {
          const { posting, transaction, date, priorTransactionId, balanceBefore, predecessor } = row;
          if (!transaction) continue;
          const event = consumerDebtOriginalQuery(binding, run, date);
          operations.push({ descriptor: { id: transaction.id, domain: "liabilities", operationClass: "liabilities:issuer_card_charge",
            sequencingInstant: date, dependsOn: [...(predecessor === undefined ? [] : [predecessor]),
              ...(boundaryPaymentWork === undefined ? [] : [boundaryPaymentWork])], resourceAccesses: [], traceRefs: transaction.traceRefs ?? [] },
          execute: candidate => {
            if (readObservedIssuer(event, document)?.digest !== selected.source.digest)
              rejectConsumerDebtSource("Original issuer activity is unavailable or changed for the selected charge");
            if (posting.recognition === "already_recognized") {
              const proof = candidate.state.d2PostedTransactions?.[transaction.id];
              if (proof?.registration.kind !== "consumer_debt_original" || !same(proof.transaction, transaction) ||
                  proof.registration.evidence.cardRecognition?.id !== recognitionId(row.id) ||
                  !candidate.state.identities.recognitionIds.includes(recognitionId(row.id)))
                rejectConsumerDebtSource("Observed card recognition lacks the actual matching canonical journal");
              return { ...candidate, facts: {} };
            }
            applyConsumerDebtPosting(candidate.state, transaction, { version: "b1-debt-posting/v1", query: event,
              issuerDigest: selected.source.digest, eventId: posting.postingId, liabilityId, balanceBefore, role: "original",
              cardRecognition: { kind: posting.kind, id: recognitionId(row.id) },
              ...(row.claim === undefined ? {} : { claim: row.claim }),
              ...(priorTransactionId === undefined ? {} : { priorTransactionId }) });
            return { ...candidate, facts: consumerDebtJournalFacts(transaction, tier) };
          } });
        }
        operations.push({ descriptor: { id: `b1:card:closing:${binding.liabilityId}:${period.start}`, domain: "liabilities",
          operationClass: "liabilities:issuer_card_coverage", sequencingInstant: subtractMilliseconds(period.end, 1),
          dependsOn: operations.slice(operationStart).map(operation => operation.descriptor.id),
          resourceAccesses: [], traceRefs: [] },
        execute: candidate => {
          if (!candidate.state.liabilities[liabilityId]?.balance.equals(selected.statement.statementTotal))
            rejectConsumerDebtSource("Issuer cycle closing liability differs from the actual canonical balance");
          return { ...candidate, facts: {} };
        } });
      }
      return { id, operations };
    }),
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.add(participant);
  return participant;
}

registerHouseholdParticipantCodec({ codec: consumerCardOriginalCodec, owns,
  restore: value => createConsumerCardOriginalParticipant(value as ConsumerDebtParticipantConfiguration) });
registerHouseholdParticipantCodec({ codec: legacyConsumerCardOriginalCodec, owns,
  restore: value => cardParticipant(value as ConsumerDebtParticipantConfiguration, legacyConsumerCardOriginalCodec) });
