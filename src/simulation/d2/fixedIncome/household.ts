import { domainId } from "../../../identity/index.js";
import { ValidationError } from "../../../diagnostics/index.js";
import { applyFixedIncomeEventAtomically, cloneAuthoritativeState, observeCommittedFixedIncomeSources, retainIncompleteFixedIncomeObservation,
  registerHouseholdCallbackOwner, type AuthoritativeState } from "../../../state/index.js";
import { instant } from "../../../time/index.js";
import type { HouseholdKernelParticipant } from "../../householdExecution.js";
import { immutableConfiguration } from "../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../r3/participantCodec.js";
import { SummaryOperationSink } from "../../r3/summarySink.js";
import { canonicalSerialize, type RunContext } from "../../run.js";
import { taxDiagnostic, taxOutputCapabilities } from "../../tax/contracts.js";
import { recognizeFixedIncomeTaxEconomics } from "../../tax/participant.js";
import { qualifyFixedIncomeEvent, type FixedIncomeRunScope, type FixedIncomeSelection } from "./settlementQualification.js";

export interface HouseholdFixedIncomeSelection {
  readonly run: FixedIncomeRunScope;
  readonly events: readonly FixedIncomeSelection[];
}

const owned = new WeakSet<object>();
export const ownsHouseholdFixedIncome = (participant: object): boolean => owned.has(participant);
const participantId = "d2_fixed_income";
const codec = "d2-fixed-income/v1";
export const claimsHouseholdFixedIncome = (participant: HouseholdKernelParticipant): boolean =>
  participant.id === participantId || participant.portableCodec === codec;
export function assertHouseholdFixedIncomeOperationOwner(participant: HouseholdKernelParticipant,
  prepared: ReturnType<HouseholdKernelParticipant["prepare"]>): void {
  if (!ownsHouseholdFixedIncome(participant) && prepared.operations.some(({ descriptor }) => descriptor.operationClass === "fixed_income:occurrence"))
    throw new ValidationError({ severity: "error", code: "FIXED_INCOME_PARTICIPANT_OWNER_REQUIRED", entityType: "household_projection",
      message: "Selected fixed-income originals require the source-owned participant." });
}
const eventAddress = (selection: FixedIncomeSelection) =>
  selection.family === "tips" ? selection.binding.event : selection.binding;
const executionFailure = (eventId: string, message: string) => new ValidationError({
  severity: "error", code: "FIXED_INCOME_EVENT_NOT_ADMITTED", entityType: "fixed_income_event", entityId: eventId, message,
});

function assertRun(input: HouseholdFixedIncomeSelection, context: RunContext): void {
  const scope = input.run;
  if (scope.runId !== context.runId || scope.scenarioId !== context.scenarioId || scope.asOf !== context.asOf ||
    scope.dataCutoff !== context.dataCutoff || context.simulationStart < scope.simulationStart || context.simulationEnd > scope.simulationEnd)
    throw new Error("FIXED_INCOME_PARTICIPANT_RUN_MISMATCH");
}

/** Shared scheduler adapter; the writer requalifies on the actual candidate
 * and commits all underlying effects as one event. */
export function createHouseholdFixedIncomeParticipant(raw: HouseholdFixedIncomeSelection): HouseholdKernelParticipant {
  const input = immutableConfiguration(raw);
  const ids = input.events.map(selection => eventAddress(selection).occurrenceId);
  if (ids.length === 0 || new Set(ids).size !== ids.length) throw new Error("FIXED_INCOME_DUPLICATE_SELECTION");
  const byMonth = new Map<string, FixedIncomeSelection[]>();
  const holdings = new Set<string>();
  for (const selection of input.events) {
    const month = eventAddress(selection).effectiveAt.slice(0, 7);
    const rows = byMonth.get(month) ?? [];
    rows.push(selection);
    byMonth.set(month, rows);
    holdings.add(selection.binding.identity.holdingId);
  }
  const id = participantId;
  const participant = Object.freeze({
    id, version: "fixed-income-household/v1", portableCodec: codec, economicInputs: input,
    prepare: (context, period, opening, _work, tier) => {
      assertRun(input, context);
      const operations: ReturnType<HouseholdKernelParticipant["prepare"]>["operations"][number][] = [];
      const selected = byMonth.get(period.start.slice(0, 7)) ?? [];
      const selectedHoldings = new Set(selected.map(selection => selection.binding.identity.holdingId));
      for (const holdingId of holdings) {
        if (selectedHoldings.has(holdingId) || opening.state.positions[holdingId]?.quantity.amount.isZero()) continue;
        const eventId = `fixed-income-uncovered:${holdingId}:${period.start}`;
        const diagnostics = [taxDiagnostic("fixed_income_source_coverage", "No independently addressed issuer checkpoint for this active holding in the period.", undefined, eventId)];
        const incomplete = { dependency: "tax_independent" as const, status: "incomplete" as const, diagnostics };
        operations.push({ descriptor: { id: eventId, domain: "fixed_income", operationClass: "fixed_income:occurrence",
          sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
          execute: current => ({ ...current, facts: { taxDiagnostics: diagnostics, outputCapabilities: {
            ...taxOutputCapabilities(diagnostics), currentPosition: incomplete, statementIncome: incomplete,
          } } }) });
      }
      for (const selection of selected) {
        const address = eventAddress(selection), at = instant(`${address.effectiveAt}T00:00:00.000Z`);
        if (at < period.start || at >= period.end) continue;
        const expected = qualifyFixedIncomeEvent(selection, input.run);
        const bank = expected.status === "qualified" ? expected.event.bank : undefined;
        const eventId = `fixed-income:${address.occurrenceId}`;
        operations.push({
          descriptor: { id: eventId, domain: "fixed_income", operationClass: "fixed_income:occurrence",
            sequencingInstant: at, dependsOn: [], traceRefs: [],
            resourceAccesses: bank === undefined ? [] : [{ kind: "account_cash", accountId: domainId("account", bank.context.bankAccountId), mode: "produce" }] },
          execute: opening => {
            if (expected.status === "incomplete") {
              const state = cloneAuthoritativeState(opening.state);
              let actual: ReturnType<typeof retainIncompleteFixedIncomeObservation>;
              try { actual = retainIncompleteFixedIncomeObservation(state, selection, input.run); }
              catch (error) { throw executionFailure(eventId, error instanceof Error ? error.message : "Fixed-income source observation failed."); }
              if (canonicalSerialize(actual) !== canonicalSerialize(expected)) throw executionFailure(eventId, "Fixed-income issuer evidence changed before execution.");
              const diagnostics = [taxDiagnostic("fixed_income_source", expected.code, undefined, eventId)];
              const incomplete = { dependency: "tax_independent" as const, status: "incomplete" as const, diagnostics };
              return { ...opening, state, facts: { taxDiagnostics: diagnostics, outputCapabilities: {
                ...taxOutputCapabilities(diagnostics), currentPosition: incomplete, statementIncome: incomplete,
              } } };
            }
            const state = cloneAuthoritativeState(opening.state);
            let posted: ReturnType<typeof applyFixedIncomeEventAtomically>;
            try {
              posted = applyFixedIncomeEventAtomically(state, selection, input.run);
            } catch (error) {
              if (error instanceof ValidationError) throw error;
              throw executionFailure(eventId, error instanceof Error ? error.message : "Fixed-income event admission failed.");
            }
            if (posted.status !== "committed" || canonicalSerialize(posted.event) !== canonicalSerialize(expected.event))
              throw executionFailure(eventId, "Fixed-income issuer evidence changed before execution.");
            const tax = recognizeFixedIncomeTaxEconomics(posted.event);
            // The issuer character is consumed by the canonical tax participant.
            // Only its annual evaluation can establish tax-dependent completeness.
            const facts = { ...tax, ...(tax.taxDiagnostics.length === 0 ? {} : {
              outputCapabilities: taxOutputCapabilities(tax.taxDiagnostics),
            }) };
            if (tier === "summary") {
              const sink = new SummaryOperationSink(context.baseCurrency);
              for (const transaction of posted.transactions) sink.transaction(transaction);
              return { ...opening, state, facts: { ...facts, summary: { evidence: sink.snapshot() } } };
            }
            return { ...opening, state, facts: { ...facts, transactions: posted.transactions } };
          },
        });
      }
      return { id, operations };
    },
  } satisfies HouseholdKernelParticipant);
  owned.add(participant);
  return participant;
}

/** Release checks use the canonical committed occurrence keys and freshly
 * observed originals. The portable participant contains only source addresses. */
export function observeHouseholdFixedIncomeSources(participants: readonly HouseholdKernelParticipant[] | undefined,
  context: RunContext, state: AuthoritativeState): void {
  for (const participant of participants ?? []) {
    if (!ownsHouseholdFixedIncome(participant)) continue;
    const input = participant.economicInputs as HouseholdFixedIncomeSelection;
    assertRun(input, context);
    observeCommittedFixedIncomeSources(state, input.events, input.run);
  }
}

registerHouseholdCallbackOwner("fixed_income", ownsHouseholdFixedIncome);
registerHouseholdParticipantCodec({ codec, restore: value => createHouseholdFixedIncomeParticipant(value as HouseholdFixedIncomeSelection),
  owns: ownsHouseholdFixedIncome });
