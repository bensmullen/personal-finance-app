import { addPersonalObject, type PersonalDraft } from "../../../../../src/application/personalMvp.js";
import { compileLiabilities } from "../../../../../src/application/compiler/liabilities.js";
import { generatedOccurrenceKey } from "../../../../../src/identity/index.js";
import type { IssuerSource } from "../../../../../src/simulation/d2/debt/revolving/index.js";
import type { Source } from "../../../../../src/simulation/d2/debt/heloc/index.js";
import type { ConsumerCardCycleOriginal, ConsumerCardPaymentOriginal } from "../../../../../src/simulation/d2/integration/b1Shared/cardOriginal.js";
import type { ConsumerHelocDrawOriginal } from "../../../../../src/simulation/d2/integration/b1Shared/helocDraw.js";
import { registerConsumerDebtPublisher } from "../../../../../src/simulation/d2/integration/b1Shared/originals.js";
import type { ConsumerDebtOriginalQuery, ConsumerDebtSourceBinding } from "../../../../../src/simulation/d2/integration/b1Shared/references.js";
import type { RunContext } from "../../../../../src/simulation/run.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { instant } from "../../../../../src/time/index.js";
import { money, USD } from "../../../../../src/values/index.js";
import { uuid } from "../../medicareBank/scenario.js";
import { at, date, family, request, start, type meter } from "./household.js";

export const debtIds = { card: uuid(8850), student: uuid(8851), heloc: uuid(8852) };
type Mode = "funded" | "low_cash" | "bank_withdrawn" | "one_cent_changed";

export function installDebt(key: string, context: RunContext, input: PersonalDraft, work: ReturnType<typeof meter>, mode: Mode) {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const run = { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd };
  const binding = (familyName: ConsumerDebtSourceBinding["family"], liabilityId: string, personId: string, bankAccountId: string): ConsumerDebtSourceBinding => ({
    version: "b1-debt-source/v1", family: familyName, liabilityId, bankAccountId, personId, legalOwnerId: personId,
    householdId: family.household, scenarioId, issuerId: `cedar-${familyName}-servicer`, issuerAccountId: `cedar-${familyName}-account`,
    issuer: { publisherId: `cedar:${key}:${familyName}:issuer`, locator: `cedar-${familyName}-original`, revisionId: "1" },
    bank: { publisherId: `cedar:${key}:${familyName}:bank`, locator: `cedar-${familyName}-bank`, revisionId: "1" },
  });
  const card = binding("credit_card", debtIds.card, family.retiree, family.personal);
  const heloc = binding("heloc", debtIds.heloc, family.retiree, family.personal);
  const student = binding("student", debtIds.student, family.worker, family.checking);
  const selection = {
    consumerDebtSources: [card, heloc, student],
    liabilityExecutionProfiles: [{ liabilityId: student.liabilityId, kind: "vs4_fixed_monthly_fully_amortizing" as const,
      paymentAnchor: "2026-01-26", totalPayments: 2, fundingAccountId: student.bankAccountId,
      settlementPriority: 0, openingContractStatus: "current" as const }],
  };
  let model = input;
  for (const [ref, principal] of [[card, "120.35"], [heloc, "0"], [student, "202.82"]] as const) {
    model = addPersonalObject(model, "Liability", ref.liabilityId, { name: `Cedar ${ref.family}`, liability_type: ref.family,
      owner_id: ref.legalOwnerId, principal, current_balance: principal, interest_rate: "0", rate_type: "fixed",
      payment_frequency: "monthly", origination_date: start,
    });
  }
  const preview = compileLiabilities(model, request(model, 2, runId, { ...selection, asOf: start, dataCutoff: start }).request.compiler.liabilities!);
  if (preview.status !== "compiled") throw new Error(JSON.stringify(preview.diagnostics));
  const loan = preview.value.input.loans[0]!;
  const revision = { status: "active" as const, revisionId: "1", publishedAt: at("2025-12-12"), knownAt: at("2025-12-12"),
    effectiveFrom: simulationStart, effectiveUntil: simulationEnd };
  const contract = { ...revision, original: {
    reference: { version: "fixed-loan-original-reference/v2", publisherId: student.issuer.publisherId, lenderId: student.issuerId,
      lenderAccountId: student.issuerAccountId, contractSourceId: student.issuer.locator, binding: student, run },
    householdId: family.household, borrowerId: family.worker, legalOwnerId: family.worker,
    loanId: loan.id, principalLiabilityId: student.liabilityId, interestPayableLiabilityId: loan.interestPayableLiabilityId,
    debtFamily: "student", originalPrincipal: money("202.82"), annualRate: loan.annualRate, totalPayments: 2, paymentSchedule: loan.paymentSchedule,
  } };
  const bankDocument = (ref: ConsumerDebtSourceBinding, eventId: string, eventAt: ReturnType<typeof at>,
    amount: string, direction: "credit" | "debit") => ({
    householdId: family.household, personId: ref.personId, accountId: ref.bankAccountId,
    accountOwnerId: ref.bankAccountId === family.checking ? family.household : family.retiree,
    accountKind: "checking" as const, authorization: { authorizationId: `cedar-bank:${eventId}`, eventId, eventAt, amount: money(amount), direction },
  });
  type Published = { original: object; observation?: ReturnType<typeof at>; books?: readonly object[] };
  const control: { withdrawn?: boolean; changedAt?: ReturnType<typeof at>; reads: number } = { reads: 0 };
  const publish = (ref: ConsumerDebtSourceBinding, kind: "issuer" | "bank",
    select: (query: ConsumerDebtOriginalQuery) => Published | undefined) => {
    const role = `${ref.family}:${kind}`;
    const encoded = canonicalSerialize(run);
    const address = canonicalSerialize(ref);
    registerConsumerDebtPublisher({ kind, publisherId: ref[kind].publisherId, read: query => {
      const record = canonicalSerialize(query.binding) === address && canonicalSerialize(query.run) === encoded ? select(query) : undefined;
      if (!record) return work.read(role, undefined, []);
      const { original, observation, books } = record;
      const envelope = { version: "b1-debt-original-inventory/v1" as const, kind, query, checkedAt: asOf,
        completeThrough: dataCutoff, completeness: "complete" as const, revisions: [{ ...revision,
          ...(observation === undefined ? {} : { publishedAt: observation, knownAt: observation }), original }] };
      return work.read(role, envelope, books ?? [original]);
    } });
  };
  const services = new Map(["2026-01-26", "2026-02-26"].map(day => {
    const eventAt = at(day);
    const occurrence = generatedOccurrenceKey({ scenarioId, primitiveInstanceId: loan.primitiveIds.schedule, scheduledAt: eventAt,
      semanticEffectType: "liability-payment", economicTargetId: loan.principalLiabilityId });
    const payment = { ...revision, original: { sourceId: `cedar-student:${day}`, contractSourceId: student.issuer.locator,
      eventAt, taxYear: 2026, contractualPayment: money("101.41"), currentInterest: money("0"), interestDue: money("0"),
      principalDue: money("101.41"), bank: { publisherId: student.bank.publisherId, sourceId: student.bank.locator, accountId: student.bankAccountId } } };
    const bank = bankDocument(student, `liability-required:${loan.id}:${occurrence}`, eventAt, "101.41", "debit");
    return [eventAt, { payment, bank }] as const;
  }));
  publish(student, "issuer", query => {
    const row = services.get(query.eventAt);
    return row && { original: { contractHistory: [contract], paymentHistory: [row.payment] }, books: [contract, row.payment] };
  });
  publish(student, "bank", query => {
    const row = services.get(query.eventAt);
    if (!row || row.bank.authorization.eventId !== query.bankEvent?.eventId) return undefined;
    if (control.changedAt === query.eventAt && ++control.reads > 1)
      return { original: { ...row.bank, authorization: { ...row.bank.authorization, amount: money("101.42") } } };
    return { original: row.bank };
  });

  const cardTerms: IssuerSource = { issuerId: card.issuerId, cardAccountId: card.issuerAccountId, personId: card.personId,
    start: date(start), endExclusive: date("2027-01-01"), asOf: date(start), ruleSnapshotId: "cedar-card-terms",
    jurisdiction: "US-test", ruleFamily: "issuer_statement", sourcePublication: "Cedar issuer original terms",
    projectionStatus: "verified", version: "1" };
  const january: ConsumerCardCycleOriginal = { version: "b1-card-cycle-document/v1",
    postingInstants: [{ postingId: "cedar-purchase", effectiveAt: at("2026-01-08") },
      { postingId: "cedar-refund", effectiveAt: at("2026-01-09") }, { postingId: "cedar-card-interest", effectiveAt: at("2026-01-31") }],
    statement: { instrumentFamily: "credit_card", householdId: family.household, personId: card.personId,
      issuerId: card.issuerId, cardAccountId: card.issuerAccountId, currency: USD, statementId: "cedar-card-january",
      cycle: { start: date(start), endExclusive: date("2026-02-01") }, statementDate: date("2026-02-01"), dueDate: date("2026-02-20"),
      statementSource: cardTerms, openingPrincipal: money("120.35"), openingBasis: "principal_only_no_unpaid_charges",
      statementPrincipal: money("180.43"), statementInterest: money("3.04"), statementFees: money("0"), statementTotal: money("183.47"),
      balanceBasis: "principal_plus_itemized_charges", interestPolicy: "issuer_statement_quote",
      transactions: [{ kind: "purchase", postingId: "cedar-purchase", effectiveAt: date("2026-01-08"), sequence: 0,
        amount: money("71.23"), recognition: "propose_expense", source: cardTerms },
      { kind: "refund", postingId: "cedar-refund", effectiveAt: date("2026-01-09"), sequence: 0,
        originalPurchasePostingId: "cedar-purchase", amount: money("11.15"), recognition: "propose_expense", source: cardTerms }],
      charges: [{ kind: "interest", postingId: "cedar-card-interest", effectiveAt: date("2026-01-31"), sequence: 0,
        amount: money("3.04"), recognition: "propose_expense", source: cardTerms }],
      minimum: { kind: "issuer_quote", amount: money("30.00"), source: cardTerms },
      postingPolicy: { convention: "posted_date_end_exclusive", completeCycleActivity: true, source: cardTerms },
    },
  };
  const cardAt = at("2026-02-01");
  const cardPayment: ConsumerCardPaymentOriginal = { version: "b1-card-payment-document/v1", statementId: january.statement.statementId,
    statementEventAt: at(start), effectiveAt: cardAt, issuerAuthorizationId: "cedar-issuer-card-payment",
    payment: { operationId: "cedar-card-bank-payment", payerId: card.personId, sourceAccountId: card.bankAccountId,
      effectiveAt: date("2026-02-01"), funding: { kind: "requested", amount: money("22.05") },
      balanceConvention: "statement_only_no_intervening_activity", source: cardTerms },
    allocationPolicy: { kind: "issuer_order", order: ["interest", "fees", "principal"], source: cardTerms },
    authorizedAllocation: { principal: money("19.01"), interest: money("3.04"), fees: money("0") },
  };
  const cardDebit = bankDocument(card, cardPayment.payment.operationId, cardAt, "22.05", "debit");
  // This scope deliberately stops card issuer coverage at January. The
  // independently authorized February payment references January's statement.
  publish(card, "issuer", q => q.issuerPurpose === "card_payment"
    ? q.eventAt === cardAt ? { original: cardPayment, observation: cardAt } : undefined
    : q.eventAt < cardAt ? { original: january, observation: cardAt } : undefined);
  publish(card, "bank", q => q.eventAt === cardAt && q.bankEvent?.eventId === cardPayment.payment.operationId && !control.withdrawn
    ? { original: cardDebit, observation: cardAt } : undefined);

  const drawAt = at(mode === "low_cash" ? "2026-02-02" : "2026-01-29");
  const first = date(drawAt.startsWith("2026-02") ? "2026-02-01" : start);
  const next = date(drawAt.startsWith("2026-02") ? "2026-03-01" : "2026-02-01");
  const lineTerms: Source = { householdId: family.household, personId: heloc.personId, lineId: heloc.issuerAccountId,
    liabilityAccountId: heloc.liabilityId, bankAccountId: heloc.bankAccountId, ruleSnapshotId: "cedar-line-2026",
    jurisdiction: "US-test", sourcePublication: "Cedar HELOC signed terms", version: "1", projectionStatus: "verified",
    publishedAt: date("2025-12-12"), asOf: date("2025-12-12"), start: date("2024-01-01"), endExclusive: date("2036-01-01") };
  const draw: ConsumerHelocDrawOriginal = { version: "b1-heloc-draw-document/v1", issuerId: heloc.issuerId,
    drawInstants: [{ operationId: "cedar-line-draw", effectiveAt: drawAt }], request: {
      period: { start: first, endExclusive: next }, evaluatedAsOf: date("2026-03-01"), householdId: family.household,
      borrowerId: heloc.personId, ownerId: heloc.legalOwnerId, lineId: heloc.issuerAccountId, liabilityAccountId: heloc.liabilityId,
      bankAccountId: heloc.bankAccountId, currency: USD, source: lineTerms, creditLimit: money("2000"), openingPrincipal: money("0"),
      openedAt: date("2024-01-01"), closedAt: date("2030-01-01"), maturityAt: date("2035-01-01"), revokedAt: null,
      drawWindow: { start: date("2024-01-01"), endExclusive: date("2030-01-01") }, phases: [
        { start: date("2024-01-01"), endExclusive: date("2030-01-01"), kind: "interest_only_draw" },
        { start: date("2030-01-01"), endExclusive: date("2035-01-01"), kind: "amortizing" },
      ],
      rate: { source: lineTerms, indexId: "cedar-sourced-index", spreadPpm: 20000n, lookbackDays: 2, resetIntervalDays: 31,
        priorResetAt: first, priorRatePpm: 60000n, nextResetOrdinal: 2, roundingIncrementPpm: 1000n, rounding: "half_up",
        initialCapPpm: 20000n, recurringCapPpm: 10000n, lifetimeFloorPpm: 30000n, lifetimeCeilingPpm: 120000n,
        legalMaximum: null, resets: [], observations: [] },
      interest: { source: lineTerms, dayCount: "actual_365_fixed", compounding: "simple", posting: "period_end_after_daily_activity",
        rounding: "half_up", dueAt: next },
      events: [{ operationId: "cedar-line-draw", authorizationId: "cedar-issuer-line-draw", kind: "draw",
        effectiveAt: date(drawAt.slice(0, 10)), sequence: 0, actorId: heloc.personId, bankAccountId: heloc.bankAccountId,
        authorized: true, amount: money("60.05"), source: lineTerms, funding: null }],
    },
  };
  const drawBank = bankDocument(heloc, "cedar-line-draw", drawAt, "60.05", "credit");
  publish(heloc, "issuer", q => q.issuerPurpose === undefined && (q.eventAt === at(first) || q.eventAt === drawAt)
    ? { original: draw } : undefined);
  publish(heloc, "bank", q => q.eventAt === drawAt && q.bankEvent?.eventId === "cedar-line-draw" ? { original: drawBank } : undefined);

  if (mode === "bank_withdrawn") control.withdrawn = true;
  if (mode === "one_cent_changed") control.changedAt = instant("2026-02-26T00:00:00.000Z");
  return { model, selection, control, loan };
}
