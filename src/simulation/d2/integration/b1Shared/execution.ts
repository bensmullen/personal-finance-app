import type { AccountingTransaction } from "../../../../accounting/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../lineage/index.js";
import { cloneAuthoritativeState, consumerHelocChargeLiabilityId, isConsumerDebtOriginalParticipant, observeAuthoritativeSourceHistory,
  type AuthoritativeState } from "../../../../state/index.js";
import type { Period } from "../../../../time/index.js";
import { USD } from "../../../../values/index.js";
import type { HouseholdOperationFacts } from "../../../r3/domainOperations.js";
import type { ExecutableHouseholdProjection, HouseholdKernelParticipant } from "../../../householdExecution.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import { canonicalSerialize } from "../../../run.js";
import { captureFixedLoanReplayObservations, observeFixedLoanOriginal } from "../fixedLoanOriginalBridge/observation.js";
import { readConsumerDebtOriginal } from "./originals.js";
import { isScheduledConsumerDebtPreparation } from "./preparation.js";
import { consumerDebtOriginalQuery, rejectConsumerDebtSource, type ConsumerDebtOriginalQuery,
  type ConsumerDebtRunScope, type ConsumerDebtSourceBinding } from "./references.js";

export interface ConsumerDebtParticipantConfiguration {
  readonly bindings: readonly ConsumerDebtSourceBinding[];
  readonly run: ConsumerDebtRunScope;
}

export const sameConsumerDebtData = (a: unknown, b: unknown): boolean =>
  a === undefined || b === undefined ? a === b : canonicalSerialize(a) === canonicalSerialize(b);
export const consumerDebtTraceRefs = (liabilityId: string, sourceRuleId: string) => [
  calculationTraceRef(calculationTraceId(`compiler:canonical:Liability:${liabilityId}`)),
  calculationTraceRef(calculationTraceId(sourceRuleId)),
];

export function assertConsumerDebtRun(run: ConsumerDebtRunScope, context: ConsumerDebtRunScope, period: Period): void {
  if (context.runId !== run.runId || context.scenarioId !== run.scenarioId || context.asOf !== run.asOf ||
      context.dataCutoff !== run.dataCutoff || period.start < run.simulationStart || period.end > run.simulationEnd)
    rejectConsumerDebtSource("Selected debt participant does not match the actual forecast run");
}

export function readObservedIssuer<T>(query: ConsumerDebtOriginalQuery, validate: (value: unknown) => value is T) {
  const { binding, run, eventAt } = query;
  const issuerQuery = consumerDebtOriginalQuery(binding, run, eventAt, undefined, query.issuerPurpose);
  const read = () => readConsumerDebtOriginal("issuer", issuerQuery, validate);
  const answer = read();
  const digest = (row: ReturnType<typeof read>) => row.status === "qualified" ? row.digest : "unavailable";
  observeFixedLoanOriginal("issuer", canonicalSerialize(issuerQuery), digest(answer), () => digest(read()), eventAt);
  return answer.status === "qualified" ? answer : undefined;
}

export function consumerDebtJournalFacts(transaction: AccountingTransaction, tier: "detail" | "summary"): HouseholdOperationFacts {
  const tax = transaction.legs.some(leg => leg.type === "expense") ? {
    outputCapabilities: { consumerDebtTax: { dependency: "tax_affected" as const, status: "incomplete" as const, diagnostics: [] } },
  } : {};
  if (tier === "detail") return { ...tax, transactions: [transaction], traceRefs: transaction.traceRefs ?? [] };
  const sink = new SummaryOperationSink(USD);
  sink.transaction(transaction);
  return { ...tax, summary: { evidence: sink.snapshot() } };
}

export function incompleteConsumerDebt(entityId: string, code: string, message: string): HouseholdOperationFacts {
  return { diagnostics: [{ severity: "warning", code, entityType: "Liability", entityId, message }],
    outputCapabilities: Object.fromEntries(["cash", "liabilities", "netWorth", "interestExpense"].map(field =>
      [field, { dependency: "tax_affected", status: "incomplete", diagnostics: [] }])) };
}

export function issuerCardMinimumEvidence(facts: readonly HouseholdOperationFacts[]) {
  const rows = facts.flatMap(fact => fact.issuerCardMinimum === undefined ? [] : [fact.issuerCardMinimum]);
  return rows.length === 0 ? {} : { issuerCardMinimums: Object.freeze(rows) };
}

export function assertIssuerCardMinimumOwner(participant: HouseholdKernelParticipant, facts: HouseholdOperationFacts): void {
  if (facts.issuerCardMinimum !== undefined && (participant.id !== "b1_card_original" || !isConsumerDebtOriginalParticipant(participant)))
    rejectConsumerDebtSource("Issuer minimum evidence must come from the owned card participant");
}

export function consumerDebtPreparation(prepare: HouseholdKernelParticipant["prepare"]): HouseholdKernelParticipant["prepare"] {
  return (context, period, opening, work, tier) => {
    if (isScheduledConsumerDebtPreparation(opening)) return prepare(context, period, opening, work, tier);
    observeAuthoritativeSourceHistory(opening.state, context);
    const prepared = captureFixedLoanReplayObservations(() => prepare(context, period, opening, work, tier));
    prepared.recheck();
    observeAuthoritativeSourceHistory(opening.state, context);
    return Object.freeze({ id: prepared.result.id, operations: Object.freeze(prepared.result.operations.map(operation => Object.freeze({
      ...operation,
      execute: (candidate: typeof opening, statuses: Map<string, string>) => {
        prepared.recheck();
        observeAuthoritativeSourceHistory(candidate.state, context);
        const selected = captureFixedLoanReplayObservations(() => operation.execute({ ...candidate, state: cloneAuthoritativeState(candidate.state) }, statuses));
        prepared.recheck();
        selected.recheck();
        observeAuthoritativeSourceHistory(selected.result.state, context);
        return selected.result;
      },
    }))) });
  };
}

export function revolvingDebtBalances(executable: ExecutableHouseholdProjection, state: AuthoritativeState) {
  const balances = (executable.participants ?? []).flatMap(participant => {
    if (!isConsumerDebtOriginalParticipant(participant)) return [];
    const { bindings } = participant.economicInputs as ConsumerDebtParticipantConfiguration;
    return bindings.map(({ liabilityId, family }) => {
      const balance = state.liabilities[liabilityId]?.balance ?? rejectConsumerDebtSource("Source-bound revolving liability is missing from closing state");
      const chargeBalance = family === "heloc" ? state.liabilities[consumerHelocChargeLiabilityId(liabilityId)]?.balance : undefined;
      return Object.freeze({ liabilityId, family, balance, ...(chargeBalance === undefined ? {} : { chargeBalance }) });
    });
  });
  return balances.length === 0 ? {} : { revolvingDebtBalances: Object.freeze(balances) };
}
