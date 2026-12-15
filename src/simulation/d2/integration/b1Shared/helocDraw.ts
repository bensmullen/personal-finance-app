import { accountingTransactionId, createAccountingLeg, createAccountingTransaction } from "../../../../accounting/index.js";
import { domainId } from "../../../../identity/index.js";
import { settlementId } from "../../../../semantics/identity.js";
import { applyConsumerDebtPosting, registerConsumerDebtPostingAuthority, registerHouseholdCallbackOwner,
  type ConsumerDebtPostingEvidence, type HouseholdBankEventContext } from "../../../../state/index.js";
import { instant, type Instant } from "../../../../time/index.js";
import { USD } from "../../../../values/index.js";
import { proposeHeloc, type HelocRequest, type Movement } from "../../debt/heloc/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { markConsumerDebtWork } from "../../../intraperiodScheduler.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { qualifyConsumerDebtBank } from "./bank.js";
import { prepareConsumerHelocService, qualifyHelocServicePosting } from "./helocService.js";
import { assertConsumerDebtRun, consumerDebtJournalFacts, consumerDebtPreparation, consumerDebtTraceRefs, incompleteConsumerDebt, readObservedIssuer,
  sameConsumerDebtData as same, type ConsumerDebtParticipantConfiguration } from "./execution.js";
import { consumerDebtOriginalQuery, consumerHelocDrawCodec, legacyConsumerHelocDrawCodec, rejectConsumerDebtSource, type ConsumerDebtOriginalQuery,
  type ConsumerDebtSourceBinding } from "./references.js";

export interface ConsumerHelocDrawOriginal {
  readonly version: "b1-heloc-draw-document/v1";
  readonly issuerId: string;
  readonly request: HelocRequest;
  readonly drawInstants: readonly { readonly operationId: string; readonly effectiveAt: Instant }[];
}

const midnight = (day: string) => instant(`${day}T00:00:00.000Z`);
const ownedParticipants = new WeakSet<object>();
const owns = (participant: object) => ownedParticipants.has(participant);
registerHouseholdCallbackOwner("b1_heloc_original", owns);

function document(value: unknown): value is ConsumerHelocDrawOriginal {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<ConsumerHelocDrawOriginal>;
  return row.version === "b1-heloc-draw-document/v1" && typeof row.issuerId === "string" &&
    row.request !== undefined && row.request !== null && typeof row.request === "object" && Array.isArray(row.request.events) &&
    Array.isArray(row.drawInstants);
}

function readDrawOriginal(query: ConsumerDebtOriginalQuery) {
  const { binding, run, eventAt } = query;
  const answer = readObservedIssuer(query, document);
  if (!answer) return undefined;
  const { request, issuerId, drawInstants } = answer.original;
  if (binding.family !== "heloc" || issuerId !== binding.issuerId || request.lineId !== binding.issuerAccountId ||
      request.liabilityAccountId !== binding.liabilityId || request.householdId !== binding.householdId ||
      request.borrowerId !== binding.personId || request.ownerId !== binding.legalOwnerId ||
      request.bankAccountId !== binding.bankAccountId || !request.currency.equals(USD) ||
      request.evaluatedAsOf > run.dataCutoff.slice(0, 10) || eventAt < midnight(request.period.start) ||
      eventAt >= midnight(request.period.endExclusive))
    rejectConsumerDebtSource("Issuer draw document conflicts with the canonical line, parties, or observation window");
  const dates = new Map(drawInstants.map(row => [row.operationId, row.effectiveAt]));
  if (dates.size !== drawInstants.length || dates.size !== request.events.length || request.events.some(row => {
    const at = dates.get(row.operationId);
    return at === undefined || instant(at) !== at || at.slice(0, 10) !== row.effectiveAt;
  })) rejectConsumerDebtSource("Every issuer movement must name its own exact effective instant");
  return { request, dates, digest: answer.digest };
}

function principalTransaction(binding: ConsumerDebtSourceBinding, movement: Movement, effectiveAt: Instant) {
  const draw = movement.kind === "draw";
  const amount = draw ? movement.cashDelta : movement.cashDelta.negated();
  if (!amount.isPositive() || !movement.liabilityDelta.equals(movement.cashDelta) ||
      !movement.income.isZero() || !movement.expense.isZero() || !movement.netWorthDelta.isZero() ||
      movement.sourceAccountId !== (draw ? binding.liabilityId : binding.bankAccountId) ||
      movement.destinationAccountId !== (draw ? binding.bankAccountId : binding.liabilityId))
    rejectConsumerDebtSource("Issuer movement does not reconcile to a principal-only financing movement");
  return createAccountingTransaction({ id: accountingTransactionId(movement.operationId), type: draw ? "heloc_draw" : "heloc_principal_repayment",
    date: effectiveAt, traceRefs: consumerDebtTraceRefs(binding.liabilityId, movement.ruleSnapshotId),
    legs: [createAccountingLeg({ type: "cash", posting: draw ? "debit" : "credit", accountId: domainId("account", binding.bankAccountId),
      amount, cashFlowClass: "financing" }), createAccountingLeg({ type: "liability", posting: draw ? "credit" : "debit",
      entityId: domainId("liability", binding.liabilityId), amount })] });
}

function bankEvidence(query: ConsumerDebtOriginalQuery, movement: Movement) {
  const { binding, run } = query;
  const draw = movement.kind === "draw";
  const event: HouseholdBankEventContext = { runId: run.runId, asOf: run.asOf, dataCutoff: run.dataCutoff,
    eventId: movement.operationId, eventAt: query.eventAt, direction: draw ? "credit" : "debit", householdId: domainId("household", binding.householdId),
    personId: domainId("person", binding.personId), bankAccountId: domainId("account", binding.bankAccountId) };
  const authority = qualifyConsumerDebtBank(binding, run, event, draw ? movement.cashDelta : movement.cashDelta.negated());
  if (authority.kind !== "qualified") return undefined;
  return { dependsOn: authority.dependsOn, proof: { digest: authority.inventoryDigest, authorizationId: authority.authorizationId,
    accountKind: authority.pin.accountKind, ownerId: authority.pin.personOwnerId ?? binding.householdId } satisfies NonNullable<ConsumerDebtPostingEvidence["bank"]> };
}

function deriveMovements(request: HelocRequest) {
  const result = proposeHeloc(request);
  return result.coverage === "complete" ? result.proposals[0] : undefined;
}

registerConsumerDebtPostingAuthority("heloc", (evidence, transaction, opening, principalHistory) => {
  if (evidence.query.issuerPurpose === "heloc_service" || evidence.query.issuerPurpose === "heloc_payment")
    return qualifyHelocServicePosting(evidence, transaction, opening, principalHistory);
  if (evidence.query.issuerPurpose !== undefined || evidence.chargeLiabilityId !== undefined || evidence.cardRecognition !== undefined ||
      evidence.helocServiceAllocation !== undefined) return false;
  if (evidence.claim !== undefined || evidence.bank === undefined) return false;
  const { query } = evidence;
  const selected = readDrawOriginal(query);
  if (!selected || selected.digest !== evidence.issuerDigest) return false;
  const proposal = deriveMovements(selected.request);
  const movement = proposal?.movements.find(row => row.operationId === evidence.eventId);
  if (!movement || evidence.role !== (movement.kind === "draw" ? "original" : "settlement") ||
      !same(principalTransaction(query.binding, movement, selected.dates.get(movement.operationId)!), transaction)) return false;
  const index = proposal!.movements.indexOf(movement);
  const prior = proposal!.movements[index - 1]?.operationId;
  const balanceBefore = proposal!.movements.slice(0, index).reduce((balance, row) => balance.plus(row.liabilityDelta), selected.request.openingPrincipal);
  const fundingId = selected.request.events.find(row => row.operationId === movement.operationId)?.funding?.fundingId;
  const matches = evidence.priorTransactionId === prior && evidence.issuerAuthorizationId === movement.authorizationId &&
    evidence.helocFundingId === (evidence.version === "b1-debt-posting/v3" ? fundingId : undefined) && evidence.helocServiceClaimId === undefined &&
    evidence.principalSettlementId === (movement.kind === "draw" ? undefined : settlementId(`heloc-principal:${movement.operationId}`)) &&
    evidence.balanceBefore.equals(balanceBefore) && same(evidence.bank, bankEvidence(query, movement)?.proof);
  return matches ? { fundingId } : false;
});

const incomplete = (id: string, message: string) => incompleteConsumerDebt(id, "B1_HELOC_S7_INCOMPLETE", message);

export function createConsumerHelocDrawParticipant(configuration: ConsumerDebtParticipantConfiguration): HouseholdKernelParticipant {
  return helocParticipant(configuration, consumerHelocDrawCodec);
}

function helocParticipant(configuration: ConsumerDebtParticipantConfiguration, codec: typeof consumerHelocDrawCodec | typeof legacyConsumerHelocDrawCodec):
  HouseholdKernelParticipant {
  const input = immutableConfiguration(configuration);
  const id = "b1_heloc_draw_original";
  const orderedPrincipalArchive = codec === consumerHelocDrawCodec;
  const participant: HouseholdKernelParticipant = Object.freeze({ id, version: orderedPrincipalArchive ? "2" : "1", portableCodec: codec,
    economicInputs: input,
    prepare: consumerDebtPreparation((context, period, opening, _work, tier = "detail") => {
      const { run } = input;
      assertConsumerDebtRun(run, context, period);
      const operations: ReturnType<HouseholdKernelParticipant["prepare"]>["operations"][number][] = [];
      for (const binding of input.bindings) {
        const query = consumerDebtOriginalQuery(binding, run, period.start);
        const serviceQuery = consumerDebtOriginalQuery(binding, run, period.start, undefined, "heloc_service");
        const service = prepareConsumerHelocService(serviceQuery, period, tier);
        operations.push(...service.operations);
        const selected = readDrawOriginal(query);
        const proposal = selected && deriveMovements(selected.request);
        if (selected && (midnight(selected.request.period.start) !== period.start || midnight(selected.request.period.endExclusive) !== period.end))
          rejectConsumerDebtSource("HELOC document must cover the exact period boundary");
        operations.push({ descriptor: { id: `b1:heloc:coverage:${binding.liabilityId}:${period.start}`, domain: "liabilities",
          operationClass: "liabilities:heloc_coverage", sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
        execute: candidate => {
          if (readDrawOriginal(query)?.digest !== selected?.digest)
            rejectConsumerDebtSource("Issuer original changed after period preparation");
          return { ...candidate, facts: service.covered ? {} : incomplete(binding.liabilityId, proposal === undefined
            ? "Independently authenticated HELOC draw-period evidence is unavailable or insufficient."
            : "HELOC interest recognition and servicing are incomplete.") };
        } });
        if (!selected || !proposal) continue;
        const liabilityId = domainId("liability", binding.liabilityId), bankId = domainId("account", binding.bankAccountId);
        if (!opening.state.liabilities[liabilityId]?.balance.equals(selected.request.openingPrincipal))
          rejectConsumerDebtSource("HELOC original opening principal differs from the canonical balance");
        let principal = selected.request.openingPrincipal;
        let prior: string | undefined;
        for (const movement of proposal.movements) {
          const expectedPrincipal = principal, predecessor = prior;
          const draw = movement.kind === "draw";
          principal = principal.plus(movement.liabilityDelta);
          prior = movement.operationId;
          const transaction = principalTransaction(binding, movement, selected.dates.get(movement.operationId)!);
          const fundingId = orderedPrincipalArchive ? selected.request.events.find(row => row.operationId === movement.operationId)?.funding?.fundingId : undefined;
          const event = consumerDebtOriginalQuery(binding, run, transaction.date, { eventId: movement.operationId, direction: draw ? "credit" : "debit" });
          const preparedBank = bankEvidence(event, movement);
          operations.push({ descriptor: markConsumerDebtWork({ id: movement.operationId, domain: "liabilities",
            operationClass: draw ? "liabilities:heloc_draw" : "liabilities:heloc_principal_repayment",
            sequencingInstant: transaction.date, dependsOn: [...new Set([...(predecessor === undefined ? [] : [predecessor]), ...(preparedBank?.dependsOn ?? [])])],
            resourceAccesses: preparedBank === undefined ? [] : [{ kind: "account_cash", accountId: bankId, mode: draw ? "produce" : "consume" }],
            traceRefs: transaction.traceRefs ?? [] }),
          execute: candidate => {
            if (readDrawOriginal(event)?.digest !== selected.digest)
              rejectConsumerDebtSource("Issuer original changed or is unavailable for the selected draw");
            const selectedBank = bankEvidence(event, movement);
            if (!same(selectedBank, preparedBank)) rejectConsumerDebtSource("BANK authorization or sequencing changed after HELOC preparation");
            const bank = selectedBank?.proof;
            if (!bank || (predecessor !== undefined && !candidate.state.d2PostedTransactions?.[accountingTransactionId(predecessor)]) ||
                (!draw && candidate.state.accounts[bankId]!.cash.compare(movement.cashDelta.negated()) < 0))
              return { ...candidate, facts: incomplete(binding.liabilityId, "HELOC movement lacks BANK authority, available funds, or preceding posted principal.") };
            if (!candidate.state.liabilities[liabilityId]?.balance.equals(expectedPrincipal))
              rejectConsumerDebtSource("Current HELOC principal differs from the selected issuer draw");
            applyConsumerDebtPosting(candidate.state, transaction, { version: orderedPrincipalArchive ? "b1-debt-posting/v3" : "b1-debt-posting/v1", query: event,
              eventId: movement.operationId, issuerDigest: selected.digest, liabilityId, balanceBefore: expectedPrincipal, bank, role: draw ? "original" : "settlement",
              issuerAuthorizationId: movement.authorizationId,
              ...(fundingId === undefined ? {} : { helocFundingId: fundingId }),
              ...(draw ? {} : { principalSettlementId: settlementId(`heloc-principal:${movement.operationId}`) }),
              ...(predecessor === undefined ? {} : { priorTransactionId: accountingTransactionId(predecessor) }) });
            return { ...candidate, facts: consumerDebtJournalFacts(transaction, tier) };
          } });
        }
      }
      return { id, operations };
    }),
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.add(participant);
  return participant;
}

registerHouseholdParticipantCodec({ codec: consumerHelocDrawCodec, owns,
  restore: value => createConsumerHelocDrawParticipant(value as ConsumerDebtParticipantConfiguration) });
registerHouseholdParticipantCodec({ codec: legacyConsumerHelocDrawCodec, owns,
  restore: value => helocParticipant(value as ConsumerDebtParticipantConfiguration, legacyConsumerHelocDrawCodec) });
