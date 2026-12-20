import { applyAccountingTransactionAtomically, applyD2SettlementAtomically, applyFsaRestrictedStateEventAtomically, applyNativeHouseholdOriginalAtomically, applyRestrictedFsaMedicalOriginalAtomically,
  qualifyFsaRestrictedEvent,
  authoritativeFsaPlanReceipts, authoritativeFsaRestrictedEvent, authoritativeFsaRestrictedPlan, requalifyD2SettlementReceiptHistory, registerHouseholdCallbackOwner, registerPersonBankOriginalAuthority,
  type AuthoritativeState } from "../../../../state/index.js";
import { accountingTransactionId, type AccountingTransaction } from "../../../../accounting/index.js";
import { domainId } from "../../../../identity/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../lineage/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { instant, type Instant, type Period } from "../../../../time/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import type { HouseholdWorkDescriptor } from "../../../intraperiodScheduler.js";
import { applyHouseholdExecutionOverlay, immutableConfiguration, type CompiledHouseholdKernel } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import type { HouseholdOperationFacts } from "../../../r3/domainOperations.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { evaluateFsa } from "../../health/fsa/index.js";
import type { FsaEventReference } from "../healthShared/contracts.js";
import type { PremiumRequest } from "../../health/premiums/index.js";
import type { HouseholdExpenseSourceRef } from "../householdBank/expenses.js";
import { qualifySelectedAftertaxPremium, type PremiumRepresentation } from "../aftertaxPremiums/index.js";
import { observeSelectedWageOriginal, type HouseholdWageOccurrenceSourceRef } from "../householdWages/index.js";
import type { HouseholdBankEventContext, HouseholdEconomicOriginalReference } from "../../../../state/index.js";
import { fsaCashParticipantId as participantId, fsaCashCodec as codec, runFsaCashCodec as runCodec,
  legacyFsaCashCodec, fsaCashPreparationAttempt, installFsaCashFactoryAuthority, ownsFsaCashParticipant } from "../healthShared/fsaCashAuthority.js";
import { FsaCashIncomplete, depositOperationId, originalOperationId, originalRegistration, originalTransaction,
  qualifyFsaCashOriginal, qualifyFsaCashSource, qualifyFsaMedicalService, readFsaCashSource, same,
  type FsaCashReference, type FsaCashSource, type FsaCashOrder, type FsaCashSourceFormat } from "./source.js";

export { FsaCashIncomplete, fsaCashSourceFingerprint, fsaMedicalServiceDigest, registerFsaCashSourceProvider, registerFsaMedicalServiceIssuer } from "./source.js";
export type { FsaCashSource, FsaCashSourceProvider, FsaCashReference, FsaCashOriginal, FsaCashDeposit, FsaCashStamp } from "./source.js";
export interface FsaCashInput { readonly sources: readonly FsaCashReference[]; readonly forecastEnd?: string }
const ownedParticipants = new WeakSet<object>();
const participantOriginals = new WeakMap<object, (context: RunContext) => readonly FsaCashSource[]>();
const runSources = new WeakMap<object, (context: RunContext, period?: Period, committed?: AuthoritativeState) => void>();
const premiumInventories = new WeakMap<object, SelectedHealthPremiumInventory>();
const payrollPredecessors = new WeakMap<HouseholdWorkDescriptor, string>();
export const selectedHealthPremiumInventory = (participant: HouseholdKernelParticipant): SelectedHealthPremiumInventory | undefined =>
  premiumInventories.get(participant);
registerHouseholdCallbackOwner("fsa", participant => ownedParticipants.has(participant));
export { assertFsaCashFactoryIdentity, observeFsaCashRunSources, ownsFsaCashParticipant, verifyFsaCashExpenseIndependence } from "../healthShared/fsaCashAuthority.js";
function incomplete(detail: string): never { throw new FsaCashIncomplete("source_not_qualified", detail); }

export interface FsaCashRunReference {
  readonly version: "fsa-cash-run-reference/v1" | "fsa-cash-run-reference/v2" | "health-cash-run-reference/v3";
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revision: string;
  readonly digest: string;
}
type FsaCashRunBoundary = Pick<RunContext, "runId" | "scenarioId" | "asOf" | "dataCutoff" | "simulationStart" | "simulationEnd">;
export interface FsaCashRunScope {
  readonly run: FsaCashRunBoundary;
  readonly modelFingerprint: string;
  readonly householdId: string;
  readonly memberIds: readonly string[];
}
interface FsaCashInventoryBase {
  readonly sourceId: string;
  readonly revision: string;
  readonly scope: FsaCashRunScope;
  readonly status: "complete" | "withdrawn";
  readonly sources: readonly FsaCashReference[];
}
export interface FsaStateEventSelection {
  readonly reference: FsaEventReference;
  readonly at: Instant;
}
export type FsaMemberSelection = {
  readonly personId: string;
  readonly status: "no_election";
} | {
  readonly personId: string;
  readonly status: "elected";
  readonly plans: readonly FsaEventReference["scope"][];
};
/** Independent run selection. One quote catalog covers the whole selected
 * household; positive BANK occurrences carry compact original addresses. */
export interface SelectedHealthPremiumInventory {
  readonly request: PremiumRequest;
  readonly policies: readonly { readonly policyId: string; readonly policyFingerprint: string; readonly coverageId: string;
    readonly premiumBasis: "gross" | "member"; readonly provider?: string; readonly policyNumber?: string }[];
  readonly events: readonly { readonly operationId: string; readonly source: HouseholdExpenseSourceRef;
    readonly context: Pick<HouseholdBankEventContext, "eventId" | "eventAt" | "personId" | "bankAccountId">;
    readonly representations: readonly PremiumRepresentation[] }[];
  readonly wages: readonly { readonly incomeId: string; readonly incomeFingerprint: string; readonly source: HouseholdWageOccurrenceSourceRef;
    readonly context: Pick<HouseholdBankEventContext, "eventId" | "eventAt" | "personId" | "bankAccountId">;
    readonly premiumOperationId?: string; readonly premiumOriginal?: HouseholdEconomicOriginalReference;
    readonly representations?: readonly PremiumRepresentation[] }[];
  readonly modeledSalaries: readonly { readonly incomeId: string; readonly incomeFingerprint: string }[];
  readonly zeroRepresentations?: readonly PremiumRepresentation[];
}
/** An independently published restricted-state frontier. Cash-linked events
 * remain owned by the canonical wage and reimbursement writers. */
export type FsaCashInventory = FsaCashInventoryBase & (
  | { readonly stateEvents?: never; readonly memberSelections?: never; readonly healthPremiums?: never }
  | { readonly stateEvents: readonly FsaStateEventSelection[]; readonly memberSelections: readonly FsaMemberSelection[];
      readonly healthPremiums?: SelectedHealthPremiumInventory }
);
interface FsaCashRunConfiguration {
  readonly reference: FsaCashRunReference;
  readonly scope: FsaCashRunScope;
}
type InventoryReader = (sourceId: string, scope: FsaCashRunScope) => FsaCashInventory | undefined;
interface FsaCashInventoryFrontier extends Omit<FsaCashInventoryBase, "sources"> { readonly digest: string }
interface FsaCashRunPublisher {
  readonly readInventory: InventoryReader;
  readonly readFrontier: (sourceId: string, scope: FsaCashRunScope) => FsaCashInventoryFrontier | undefined;
}
const inventoryPublishers = new Map<string, FsaCashRunPublisher>();
export function registerFsaCashRunPublisher(publisherId: string, publisher: FsaCashRunPublisher): void {
  if (!publisherId.trim() || inventoryPublishers.has(publisherId)) throw new Error("FSA_CASH_RUN_PUBLISHER_INVALID");
  inventoryPublishers.set(publisherId, Object.freeze({ readInventory: publisher.readInventory.bind(publisher),
    readFrontier: publisher.readFrontier.bind(publisher) }));
}
export function fsaCashInventoryDigest(inventory: FsaCashInventory): string {
  const { runId: _executionIdentity, ...selection } = inventory.scope.run;
  return `sha256:${sha256(canonicalSerialize({
    ...inventory, scope: { ...inventory.scope, run: selection },
    sources: [...inventory.sources].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
    ...(inventory.stateEvents === undefined ? {} : { stateEvents: [...inventory.stateEvents].sort((a, b) =>
      stateEventId(a).localeCompare(stateEventId(b))) }),
    ...(inventory.memberSelections === undefined ? {} : { memberSelections: [...inventory.memberSelections].sort((a, b) =>
      a.personId.localeCompare(b.personId)).map(row => row.status === "no_election" ? row : { ...row,
        plans: [...row.plans].sort((a, b) => planKey(a).localeCompare(planKey(b))) }) }),
  }))}`;
}
function readFsaCashRunInventory({ reference, scope }: FsaCashRunConfiguration): FsaCashInventory {
  const inventory = immutableConfiguration(inventoryPublishers.get(reference.publisherId)?.readInventory(reference.sourceId, scope));
  if (!inventory || inventory.status !== "complete"
    || inventory.sourceId !== reference.sourceId || inventory.revision !== reference.revision || !same(inventory.scope, scope)
    || (reference.version !== "fsa-cash-run-reference/v1") !== Array.isArray(inventory.stateEvents)
    || (reference.version !== "fsa-cash-run-reference/v1") !== Array.isArray(inventory.memberSelections)
    || (reference.version === "health-cash-run-reference/v3") !== (inventory.healthPremiums !== undefined)
    || inventory.sources.length > 1200 || fsaCashInventoryDigest(inventory) !== reference.digest)
    return incomplete("Complete independent FSA cash inventory is unavailable for the selected model and run");
  return inventory;
}
function observeFsaCashRunFrontier({ reference, scope }: FsaCashRunConfiguration): void {
  const current = inventoryPublishers.get(reference.publisherId)?.readFrontier(reference.sourceId, scope);
  if (!current || current.sourceId !== reference.sourceId || current.revision !== reference.revision || current.status !== "complete"
    || !same(current.scope, scope) || current.digest !== reference.digest)
    incomplete("FSA cash inventory changed during the selected run");
}
function checkFsaCashRun(scope: FsaCashRunScope, context: RunContext): void {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  if (!same(scope.run, { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd }))
    incomplete("FSA cash inventory belongs to a different run boundary");
}
export const ownsRunBoundFsaCash = (participant: HouseholdKernelParticipant): boolean => runSources.has(participant);

const planParts = (scope: FsaEventReference["scope"]) =>
  [scope.householdId, scope.personId, scope.employerId, scope.planId, scope.planYearId];
const planKey = (scope: FsaEventReference["scope"]): string => JSON.stringify(planParts(scope));
const stateEventId = ({ reference: { scope, eventId } }: FsaStateEventSelection): string =>
  JSON.stringify([planParts(scope), eventId]);

function observeStateEvent(event: FsaStateEventSelection, scope: FsaCashRunScope) {
  const { reference, at } = event;
  if (reference.scope.householdId !== scope.householdId || !scope.memberIds.includes(reference.scope.personId) ||
      instant(at) >= scope.run.simulationEnd)
    return incomplete("Restricted event is outside the selected household or horizon");
  const context = { runId: scope.run.runId, asOf: scope.run.asOf, dataCutoff: scope.run.dataCutoff, eventAt: at };
  const { effect, compactHistory } = qualifyFsaRestrictedEvent(reference, context);
  if (effect.kind !== "open" && effect.kind !== "employer" && effect.kind !== "close")
    return incomplete("Cash-linked FSA effects require their own original journal writer");
  return { context, effect, compactHistory };
}

export function createRunBoundFsaCashParticipant(configuration: FsaCashRunConfiguration): HouseholdKernelParticipant {
  const { reference, scope } = configuration;
  const { version, publisherId, sourceId, revision, digest } = reference;
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = scope.run;
  if (!["fsa-cash-run-reference/v1", "fsa-cash-run-reference/v2", "health-cash-run-reference/v3"].includes(version) || ![publisherId, sourceId, revision, scope.modelFingerprint].every(value =>
    typeof value === "string" && value.trim().length > 0 && value.length <= 256) || !/^sha256:[a-f0-9]{64}$/.test(digest)
    || !Array.isArray(scope.memberIds) || new Set(scope.memberIds).size !== scope.memberIds.length)
    return incomplete("Invalid bounded FSA cash run reference");
  const binding = immutableConfiguration<FsaCashRunConfiguration>({
    reference: { version, publisherId, sourceId, revision, digest },
    scope: { modelFingerprint: scope.modelFingerprint, householdId: domainId("household", scope.householdId),
      memberIds: scope.memberIds.map(id => domainId("person", id)).sort(),
      run: { runId: domainId("run", runId), scenarioId: domainId("scenario", scenarioId), asOf: instant(asOf),
        dataCutoff: instant(dataCutoff), simulationStart: instant(simulationStart), simulationEnd: instant(simulationEnd) } },
  });
  const inventory = readFsaCashRunInventory(binding);
  const references = inventory.sources;
  const stateEvents = inventory.stateEvents ?? [];
  if (stateEvents.length > 1200 || new Set(stateEvents.map(stateEventId)).size !== stateEvents.length)
    return incomplete("Distinct bounded restricted-state inventory required");
  const stateMonths = new Map<string, FsaStateEventSelection[]>();
  const selectedPlans = new Set<string>();
  if (inventory.memberSelections !== undefined) {
    const selectedMembers = inventory.memberSelections.map(row => row.personId);
    if (selectedMembers.length !== binding.scope.memberIds.length ||
        !same([...selectedMembers].sort(), binding.scope.memberIds))
      return incomplete("Every household member requires an independent FSA election or no-election selection");
    for (const row of inventory.memberSelections) {
      if (row.status === "no_election") continue;
      if (row.status !== "elected" || !row.plans.length) return incomplete("Missing selected FSA plan years");
      for (const plan of row.plans) {
        const key = planKey(plan);
        if (plan.householdId !== binding.scope.householdId || plan.personId !== row.personId || selectedPlans.has(key))
          return incomplete("FSA election inventory contains an unrelated or duplicate plan year");
        selectedPlans.add(key);
      }
    }
  }
  const openings = new Set<string>();
  for (const event of stateEvents) {
    const { effect } = observeStateEvent(event, binding.scope);
    const key = planKey(event.reference.scope);
    if (!selectedPlans.has(key)) return incomplete("Restricted event lacks its selected plan election");
    if (effect.kind === "open") {
      if (openings.has(key)) return incomplete("Selected plan year contains two openings");
      openings.add(key);
    }
    const month = event.at.slice(0, 7);
    const selected = stateMonths.get(month) ?? [];
    selected.push(event);
    stateMonths.set(month, selected);
  }
  if (openings.size !== selectedPlans.size)
    return incomplete("Every elected plan requires a selected canonical opening event");
  observeFsaCashRunFrontier(binding);
  const members = new Set(binding.scope.memberIds);
  const read = (context: FsaCashRunBoundary, selected = references) => selected.map(reference => {
    const source = readFsaCashSource(reference.sourceId, reference.expectedSource, "v2", context);
    const { original } = source;
    if (original.householdId !== binding.scope.householdId || !members.has(original.personId) || !members.has(original.memberId))
      incomplete("FSA cash original does not belong to the selected household and members");
    if (binding.reference.version !== "fsa-cash-run-reference/v1" &&
        (!source.restricted || !selectedPlans.has(planKey(original))))
      incomplete("Selected reimbursement requires a canonical elected plan and restricted settlement original");
    if (!source.restricted && (source.request.priorCarryover !== null || source.request.payroll.some(row => row.status === "previously_posted")))
      incomplete("Selected FSA cash depends on a canonical funding or carryover history that is unavailable");
    return source;
  });
  const sourceMonths = new Map<string, FsaCashReference[]>();
  read(binding.scope.run).forEach((source, index) => {
    const reference = references[index]!;
    const months = new Set(eventsFor(source).map(event => event.at.slice(0, 7)));
    for (const month of months) {
      const selected = sourceMonths.get(month) ?? [];
      selected.push(reference);
      sourceMonths.set(month, selected);
    }
  });
  const wageMonths = new Map<string, SelectedHealthPremiumInventory["wages"][number][]>();
  const participant = createParticipant({ sources: references, forecastEnd: binding.scope.run.simulationEnd }, "v2", binding, stateEvents, stateMonths,
    wageMonths,
    selectedPlans.size > 0 && binding.scope.run.dataCutoff < binding.scope.run.simulationEnd);
  const premiums = inventory.healthPremiums;
  const premiumMonths = new Map<string, SelectedHealthPremiumInventory["events"][number][]>();
  if (premiums !== undefined) {
    if (!Array.isArray(premiums.events) || !Array.isArray(premiums.policies) || !Array.isArray(premiums.wages) ||
        !Array.isArray(premiums.modeledSalaries) || !premiums.request ||
        premiums.events.length > 1200 || premiums.wages.length > 1200 ||
        new Set(premiums.events.map(event => event.operationId)).size !== premiums.events.length)
      return incomplete("Distinct bounded health premium due inventory required");
    for (const event of premiums.events) {
      if (!binding.scope.memberIds.includes(event.context.personId) || instant(event.context.eventAt) < binding.scope.run.simulationStart ||
          event.context.eventAt >= binding.scope.run.simulationEnd || event.source.original.family !== "health_premium")
        return incomplete("Health premium occurrence is outside the selected household or horizon");
      const month = event.context.eventAt.slice(0, 7);
      const due = premiumMonths.get(month) ?? [];
      due.push(event);
      premiumMonths.set(month, due);
    }
    if (new Set(premiums.wages.map(wage => wage.context.eventId)).size !== premiums.wages.length)
      return incomplete("Distinct actual wage occurrences required");
    for (const wage of premiums.wages) {
      const { context: due, source } = wage;
      if (!binding.scope.memberIds.includes(due.personId) || instant(due.eventAt) < binding.scope.run.simulationStart ||
          due.eventAt >= binding.scope.run.simulationEnd || due.eventId !== `tx:recognition:income:${wage.incomeId}:${due.eventAt}` ||
          source.version !== "household-wage-source/v1" || source.original.family !== "wage" ||
          source.fsa !== undefined && (!selectedPlans.has(planKey(source.fsa.scope)) || source.fsa.scope.personId !== due.personId))
        return incomplete("Selected paycheck lacks the actual household, member, plan or occurrence original");
      const month = due.eventAt.slice(0, 7);
      const selected = wageMonths.get(month) ?? [];
      selected.push(wage);
      wageMonths.set(month, selected);
    }
    premiumInventories.set(participant, premiums);
  }
  participantOriginals.set(participant, context => read(context));
  // Retain a compact commitment to each actual signed wage, including journal
  // fields outside the recurring employer publication's stable digest.
  const wageOriginals = new Map<string, string>();
  if (premiums !== undefined) for (const { context: due, source } of premiums.wages) {
    wageOriginals.set(due.eventId, observeSelectedWageOriginal(source, { ...due,
      runId: binding.scope.run.runId, asOf: binding.scope.run.asOf, dataCutoff: binding.scope.run.dataCutoff,
      householdId: domainId("household", binding.scope.householdId), direction: "credit" }));
  }
  runSources.set(participant, (context, period, committed) => {
    checkFsaCashRun(binding.scope, context);
    observeFsaCashRunFrontier(binding);
    if (period === undefined) readFsaCashRunInventory(binding);
    if (period === undefined && premiums !== undefined) {
      // The outward boundary must independently observe the complete selected
      // inventory, even when execution stopped before one of its due events.
      const clock = { runId: context.runId, asOf: context.asOf, dataCutoff: context.dataCutoff,
        householdId: domainId("household", binding.scope.householdId) };
      for (const { context: due, source } of premiums.events)
        qualifySelectedAftertaxPremium(source, { ...due, ...clock, direction: "debit" });
      for (const { context: due, source } of premiums.wages) {
        if (observeSelectedWageOriginal(source, { ...due, ...clock, direction: "credit" }) !== wageOriginals.get(due.eventId))
          incomplete("Selected signed wage original changed during the run");
      }
    }
    const verifyDue = committed !== undefined && period !== undefined && binding.reference.version !== "fsa-cash-run-reference/v1";
    if (verifyDue) for (const event of premiumMonths.get(period.start.slice(0, 7)) ?? []) {
      const { context: due, source } = event;
      if (due.eventAt < period.start || due.eventAt >= period.end) continue;
      const settlement = committed.d2PostedTransactions?.[accountingTransactionId(`tx:${due.eventId}`)];
      const recognitionId = `tx:recognition:${due.eventId.slice("settlement:obligation:".length)}`;
      const recognition = committed.d2PostedTransactions?.[accountingTransactionId(recognitionId)];
      const proof = settlement ?? recognition;
      if (!proof || proof.registration.kind !== "household_domain" ||
          proof.registration.evidence.version !== (settlement ? "household-domain-posting/v2" : "household-domain-posting/v4") ||
          !same(proof.registration.evidence.context, { ...due, runId: context.runId, asOf: context.asOf, dataCutoff: context.dataCutoff,
            householdId: binding.scope.householdId, direction: "debit" }) ||
          !same(proof.registration.evidence.originals[0]?.original, source.original) ||
          proof.registration.evidence.route.publisherId !== source.bank.publisherId || proof.registration.evidence.route.sourceId !== source.bank.sourceId)
        incomplete("Selected health premium due event was not canonically committed");
    }
    if (verifyDue) for (const wage of wageMonths.get(period.start.slice(0, 7)) ?? []) {
      const { context: due, source } = wage;
      if (due.eventAt < period.start || due.eventAt >= period.end) continue;
      const proof = committed.d2PostedTransactions?.[accountingTransactionId(due.eventId)];
      if (!proof || proof.registration.kind !== "household_domain" ||
          !same(proof.registration.evidence.context, { ...due, runId: context.runId, asOf: context.asOf, dataCutoff: context.dataCutoff,
            householdId: binding.scope.householdId, direction: "credit" }) ||
          !proof.registration.evidence.originals.some(witness => same(witness.original, source.original)) ||
          proof.registration.evidence.route.publisherId !== source.bank.publisherId || proof.registration.evidence.route.sourceId !== source.bank.sourceId ||
          !same({ fsa: proof.registration.evidence.version === "household-domain-posting/v3" ? proof.registration.evidence.fsa : undefined }, { fsa: source.fsa }) ||
          !same({ original: proof.registration.evidence.originals.find(witness => witness.original.family === "payroll_health")?.original },
            { original: wage.premiumOriginal }))
        incomplete("Selected wage or FSA funding due event was not canonically committed");
    }
    for (const event of period === undefined ? stateEvents : stateMonths.get(period.start.slice(0, 7)) ?? []) {
      const qualified = observeStateEvent(event, binding.scope);
      if (verifyDue && event.at >= period.start && event.at < period.end) {
        const actual = authoritativeFsaRestrictedEvent(committed, event.reference);
        if (!actual || !same(actual.reference, event.reference) || !same(actual.context, qualified.context) ||
            !same(actual.effect, qualified.effect)) incomplete("Selected restricted-state due event was not committed");
      }
    }
    for (const source of read(context, period === undefined ? references : sourceMonths.get(period.start.slice(0, 7)) ?? [])) {
      if (source.original.paidAt < context.simulationEnd && source.original.medicalService !== undefined)
        qualifyFsaMedicalService(source.original, context);
      if (verifyDue) for (const event of eventsFor(source)) {
        if (event.at < period.start || event.at >= period.end) continue;
        checkArchive(committed, source, true);
        if (event.role === "deposit") {
          const receipt = qualifyFsaCashSource(source, context);
          const actual = committed.d2SettlementReceipts?.[receipt.id];
          const posting = committed.d2PostedTransactions?.[receipt.paymentTransaction.id];
          if (!actual || !posting || !same(actual, receipt) || !same(posting.transaction, receipt.paymentTransaction))
            incomplete("Selected FSA reimbursement due event was not committed");
        }
      }
    }
  });
  return participant;
}

function verifyExpenseIndependence(participant: HouseholdKernelParticipant, context: RunContext,
  medicareLineage: ReadonlySet<string>): void {
  const read = participantOriginals.get(participant);
  if (read === undefined) return incomplete("Missing genuine FSA cash factory authority");
  for (const source of read(context)) {
    const { original } = source;
    if (original.paidAt >= context.simulationEnd) continue;
    if (original.medicalService === undefined) incomplete("Mixed Medicare requires independent original medical service evidence");
    qualifyFsaCashOriginal(source, context);
    if ([source.sourceId, originalOperationId(source), original.proofId, original.medicalReceiptId,
      original.expensePaymentId, original.approvalId, original.medicalService?.invoiceId].some(id => id !== undefined && medicareLineage.has(id)))
      incomplete("FSA paid expense overlaps the selected Medicare obligation");
  }
}

registerPersonBankOriginalAuthority("fsa_paid_reimbursement", (proof, context) => {
  const locator = /^fsa-cash:(.+):original$/.exec(proof.transaction.id)?.[1];
  if (locator === undefined) return false;
  try {
    const original = readFsaCashSource(decodeURIComponent(locator), undefined, "v2", context);
    qualifyFsaCashOriginal(original, context);
    return same(proof.transaction, originalTransaction(original)) && same(proof.registration, originalRegistration(original))
      ? original.original.bankCashBefore : false;
  } catch (error) {
    if (error instanceof FsaCashIncomplete || error instanceof URIError) return false;
    throw error;
  }
});

function checkArchive(state: AuthoritativeState, s: FsaCashSource, required: boolean): boolean {
  const tx = originalTransaction(s), proof = state.d2PostedTransactions?.[tx.id];
  const posted = state.identities.postedTransactionIds.includes(tx.id);
  if (posted && proof && same(proof.transaction, tx)) {
    // Canonical shared matching permits an earlier original operation ID.
    const { operationId: _actual, ...actual } = proof.registration;
    const { operationId: _expected, ...expected } = originalRegistration(s);
    if (same(actual, expected)) return true;
  }
  if (posted || proof || required) throw new FsaCashIncomplete("original_journal_unavailable", s.original.medicalReceiptId);
  return false;
}
const medicalKey = (planId: string, proofId: string, receiptId: string) => JSON.stringify([planId, proofId, receiptId]);
function checkHistory(state: AuthoritativeState, s: FsaCashSource, receipts: ReadonlyMap<string, FsaCashSource>): void {
  // The versioned compact source is reconciled with the canonical predecessor,
  // exact paid frontier and committed claim identities inside the atomic
  // restricted settlement writer. The legacy full-history route remains below.
  if (s.restricted?.reference.version === "fsa-restricted-original/v2") return;
  const result = evaluateFsa(s.request);
  const history = authoritativeFsaPlanReceipts(state, { ...s.original,
    householdId: domainId("household", s.original.householdId), personId: domainId("person", s.original.personId),
  }).filter(r => r.effectiveAt <= s.deposit.settledAt);
  for (const r of s.request.receipts) {
    const h = r.reimbursement;
    if (r.proofId === s.original.proofId || h?.status !== "settled") continue;
    // Another independently sourced deposit can be later in the same period.
    // Its documentary flag must not demand or fabricate a posting ahead of its event.
    const later = receipts.get(medicalKey(s.request.plan.planId, r.proofId, r.receiptId));
    const laterDeposit = later && eventsFor(later)[1];
    if (laterDeposit && (laterDeposit.at > s.deposit.settledAt ||
      laterDeposit.at === s.deposit.settledAt && precedes(eventsFor(s)[1]!, laterDeposit))) continue;
    const c = result.claims.find(c => c.proofId === r.proofId);
    if (!c || !history.some(p => p.claimId === c.claimId && p.settlementId === h.settlementId
      && p.amount.equals(h.approvedAmount) && p.source.medicalReceiptId === r.receiptId
      && p.source.memberId === r.memberId && p.source.payeeId === r.payeeId))
      throw new FsaCashIncomplete("posted_journal_unavailable", "Historical settled claim lacks matching canonical receipt");
  }
  for (const prior of history) {
    if (!result.claims.some(c => c.claimId === prior.claimId && c.settlementId === prior.settlementId
      && c.grossAmount.equals(prior.amount))) incomplete("Full source history omitted or changed a committed reimbursement");
  }
}
function coverage(sources: readonly FsaCashSource[], through: string, forecastEnd: string, unobservedFuture = false): HouseholdOperationFacts {
  const partial = sources.filter(s => s.deposit.settledAt < through && s.deposit.amount.compare(s.original.amount) < 0);
  // Missing the forecast horizon is incomplete; a well-sourced later
  // event *inside* the horizon is not missing coverage for the whole run.
  const pending = sources.filter(s => s.original.paidAt < through &&
    (s.deposit.settledAt >= forecastEnd || s.householdBank && s.deposit.status !== "posted"));
  const diagnostics = [
    { severity: "warning" as const, code: "FSA_PAYROLL_TAX_INCOMPLETE", entityType: "fsa_cash",
      message: "S7: No payroll, wage-base or medical-deduction tax effect is inferred from reimbursement." },
    ...(unobservedFuture && through >= forecastEnd ? [{ severity: "warning" as const, code: "FSA_FUTURE_CASH_UNOBSERVED", entityType: "fsa_cash",
      message: "The selected election is known, but actual future medical payments and reimbursements are unavailable at the run cutoff." }] : []),
    ...pending.map(s => ({ severity: "warning" as const, code: "FSA_REIMBURSEMENT_PENDING", entityType: "fsa_cash",
      message: `S7: Medical expense ${s.original.medicalReceiptId} is posted; future plan reimbursement is not yet a committed BANK deposit.` })),
    ...partial.map(s => ({ severity: "warning" as const, code: "entitlement_installment_port_required", entityType: "fsa_cash",
      message: `S7: ${s.original.amount.minus(s.deposit.amount).amount.toString()} USD unreimbursed; a separately approved later-claim allocation port is required.` })),
  ];
  return { diagnostics, outputCapabilities: {
    // Capabilities are monotonic in the household engine. Before the actual forecast
    // boundary, do not label a still-pending reimbursement incomplete forever.
    ...(through >= forecastEnd ? { fsaCashSettlement: { dependency: "tax_independent" as const,
      status: partial.length || pending.length || unobservedFuture ? "incomplete" as const : "complete" as const, diagnostics: [] } } : {}),
    fsaPayrollTax: { dependency: "tax_affected", status: "incomplete", diagnostics: [] },
  } };
}
interface Event {
  readonly source: FsaCashSource;
  readonly id: string;
  readonly at: string;
  readonly role: "original" | "deposit";
  readonly order?: FsaCashOrder;
}
const eventsFor = (s: FsaCashSource): readonly Event[] => [
  { source: s, id: originalOperationId(s), at: s.original.paidAt, role: "original",
    ...(s.original.executionOrder ? { order: s.original.executionOrder } : {}) },
  ...((s.householdBank && s.deposit.status !== "posted") ? [] : [{
    source: s, id: depositOperationId(s), at: s.deposit.settledAt, role: "deposit" as const,
    ...(s.deposit.executionOrder ? { order: s.deposit.executionOrder } : {}),
  }]),
];
const precedes = (a: Event, b: Event): boolean => !!a.order && !!b.order
  && a.order.sequenceId === b.order.sequenceId && a.order.position < b.order.position;

/** One scheduler and the canonical state writer own both economic events. */
export function createFsaCashParticipant(configuration: FsaCashInput): HouseholdKernelParticipant {
  return createParticipant(configuration, "v2");
}
/** v1 is restoration-only: retain the exact historical participant identity,
 * source version and journal proof after independent full-source agreement. */
function createParticipant(configuration: FsaCashInput, format: FsaCashSourceFormat, binding?: FsaCashRunConfiguration,
  stateEvents: readonly FsaStateEventSelection[] = [], stateMonths: ReadonlyMap<string, readonly FsaStateEventSelection[]> = new Map(),
  wageMonths: ReadonlyMap<string, SelectedHealthPremiumInventory["wages"]> = new Map(),
  unobservedFuture = false): HouseholdKernelParticipant {
  const input = immutableConfiguration({ sources: [...configuration.sources].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
    ...(configuration.forecastEnd === undefined ? {} : { forecastEnd: configuration.forecastEnd }) });
  if (binding === undefined && !input.sources.length || input.sources.some(r => typeof r.expectedSource !== "string")
    || new Set(input.sources.map(s => s.sourceId)).size !== input.sources.length)
    incomplete("Distinct source references required");
  // Codec restore re-reads independent source facts instead of treating portable bytes as authority.
  if (binding === undefined) input.sources.forEach(r => readFsaCashSource(r.sourceId, r.expectedSource, format));
  const catalogs = new WeakMap<object, { sources: readonly FsaCashSource[]; months: ReadonlyMap<string, readonly Event[]>;
    instants: ReadonlyMap<string, readonly Event[]>; receipts: ReadonlyMap<string, FsaCashSource>; coverageSources: readonly FsaCashSource[] }>();
  const references = new Map(input.sources.map(reference => [reference.sourceId, reference]));
  const participant = Object.freeze({ id: participantId, version: binding === undefined ? `paid-expense-reimbursement/${format}` :
    binding.reference.version === "health-cash-run-reference/v3" ? "health-inventory/v3" :
      binding.reference.version === "fsa-cash-run-reference/v2" ? "cash-inventory/v2" : "cash-inventory/v1",
    portableCodec: binding !== undefined ? runCodec : format === "v1" ? "d2-fsa-cash/v1" : codec, economicInputs: binding ?? input,
    prepare: (context, period, opening, work = [], tier = "detail") => {
      const attempt = fsaCashPreparationAttempt(opening);
      if (binding !== undefined) {
        if (!attempt) return incomplete("Run-bound FSA cash requires an engine-owned preparation boundary");
        const fullRun = attempt.runContext;
        checkFsaCashRun(binding.scope, fullRun);
        if (!same(context, { ...fullRun, simulationStart: period.start, simulationEnd: period.end }) ||
            period.start < fullRun.simulationStart || period.end > fullRun.simulationEnd || period.start >= period.end)
          return incomplete("FSA cash preparation is outside the selected run period");
        observeFsaCashRunFrontier(binding);
      }
      const cached = attempt === undefined ? undefined : catalogs.get(attempt);
      const sources = cached?.sources ?? input.sources.map(r => readFsaCashSource(r.sourceId, r.expectedSource, format, context));
      try { if (attempt === undefined) requalifyD2SettlementReceiptHistory(opening.state, context); }
      catch (error) {
        if (error instanceof FsaCashIncomplete) throw error;
        throw new FsaCashIncomplete("source_not_qualified", error instanceof Error ? error.message : "Canonical history unavailable");
      }
      // These references pin the entire dated FSA catalog. The selected
      // operation still reads the publisher on both sides of its writer.
      const events = cached === undefined ? sources.flatMap(eventsFor) : undefined;
      const catalog = cached ?? (() => {
        const months = new Map<string, Event[]>(), instants = new Map<string, Event[]>();
        for (const event of events!) {
          for (const [key, index] of [[event.at.slice(0, 7), months], [event.at, instants]] as const) {
            const sameTime = index.get(key) ?? [];
            sameTime.push(event);
            index.set(key, sameTime);
          }
        }
        const receipts = new Map<string, FsaCashSource>();
        for (const source of sources) {
          const key = medicalKey(source.request.plan.planId, source.original.proofId, source.original.medicalReceiptId);
          if (!receipts.has(key)) receipts.set(key, source);
        }
        const coverageSources = input.forecastEnd === undefined ? sources : sources.filter(source =>
          source.deposit.amount.compare(source.original.amount) < 0 || source.deposit.settledAt >= input.forecastEnd! ||
          source.householdBank && source.deposit.status !== "posted");
        return { sources, months, instants, receipts, coverageSources };
      })();
      const active = (attempt !== undefined ? catalog.months.get(period.start.slice(0, 7)) ?? [] : events!)
        .filter(event => event.at >= period.start && event.at < period.end);
      const operations: ReturnType<HouseholdKernelParticipant["prepare"]>["operations"][number][] = [];
      if (binding !== undefined && binding.reference.version !== "fsa-cash-run-reference/v1") {
        if (period.start === binding.scope.run.simulationStart) {
          for (const event of stateEvents.filter(event => event.at < period.start)) {
            const proof = authoritativeFsaRestrictedEvent(opening.state, event.reference);
            if (!proof || !same(proof.reference, event.reference) || proof.context.eventAt !== event.at)
              incomplete("Historical restricted event requires its actual committed opening proof");
          }
        }
        const selected = (stateMonths.get(period.start.slice(0, 7)) ?? [])
          .filter(event => event.at >= period.start && event.at < period.end)
          .map(event => ({ event, ...observeStateEvent(event, binding.scope) }));
        const precedesState = (before: typeof selected[number], after: typeof selected[number]): boolean => {
          if (before.event.at !== after.event.at) return false;
          const samePlan = planKey(before.event.reference.scope) === planKey(after.event.reference.scope);
          const predecessor = after.compactHistory?.predecessor;
          if (samePlan && predecessor?.eventId === before.event.reference.eventId &&
              predecessor.digest === before.event.reference.digest) return true;
          if (samePlan && before.effect.kind === "open" && after.effect.kind === "employer") return true;
          return before.effect.kind === "close" && before.effect.transfer !== null && after.effect.kind === "open" &&
            after.effect.transferId === before.effect.transfer.transferId &&
            same(before.effect.transfer.to, after.event.reference.scope);
        };
        for (const item of selected) {
          const { event, context: eventContext } = item;
          const key = stateEventId(event);
          if (authoritativeFsaRestrictedEvent(opening.state, event.reference) !== undefined)
            incomplete("Selected restricted event is already committed inside the execution horizon");
          const sameScope = (other: FsaEventReference["scope"]) => same(other, event.reference.scope);
          if (selected.some(other => other !== item && other.event.at === event.at &&
                sameScope(other.event.reference.scope) && !precedesState(item, other) && !precedesState(other, item)) ||
              active.some(other => other.at === event.at && sameScope({
                householdId: other.source.original.householdId, personId: other.source.original.personId,
                employerId: other.source.original.employerId, planId: other.source.original.planId,
                planYearId: other.source.original.planYearId,
              })))
            incomplete("Same-instant restricted and cash-linked events require an independently established plan sequence");
          const traceRefs = [calculationTraceRef(calculationTraceId(`fsa-state:${event.reference.publisherId}:${event.reference.digest}`))];
          operations.push({
            descriptor: { id: `fsa-state:${key}`, domain: "fsa", operationClass: "fsa:state", sequencingInstant: event.at,
              dependsOn: selected.filter(other => precedesState(other, item)).map(other => `fsa-state:${stateEventId(other.event)}`),
              resourceAccesses: [], traceRefs },
            execute: candidate => {
              observeFsaCashRunFrontier(binding);
              applyFsaRestrictedStateEventAtomically(candidate.state, event.reference, eventContext);
              observeFsaCashRunFrontier(binding);
              return { ...candidate, facts: { traceRefs } };
            },
          });
        }
        for (const wage of wageMonths.get(period.start.slice(0, 7)) ?? []) {
          const reference = wage.source.fsa;
          const due = wage.context;
          if (!reference || !selected.some(item => item.event.at === due.eventAt && same(item.event.reference.scope, reference.scope))) continue;
          const payrollContext = { ...due, runId: binding.scope.run.runId, asOf: binding.scope.run.asOf,
            dataCutoff: binding.scope.run.dataCutoff, householdId: domainId("household", binding.scope.householdId), direction: "credit" as const };
          const qualified = qualifyFsaRestrictedEvent(reference, payrollContext, payrollContext);
          const predecessor = qualified.compactHistory?.predecessor;
          if (reference.version === "fsa-restricted-original/v2" && !predecessor)
            incomplete("Same-instant FSA payroll requires its authenticated restricted predecessor");
          if (!predecessor) continue;
          const signed = qualified.payroll;
          if (!signed || signed.incomeId !== wage.incomeId || signed.final.id !== due.eventId || signed.bankAccountId !== due.bankAccountId)
            incomplete("Restricted predecessor requires the independently signed payroll occurrence");
          const prior = selected.find(item => item.event.at === due.eventAt && same(item.event.reference.scope, reference.scope) &&
            item.event.reference.publisherId === reference.publisherId && item.event.reference.eventId === predecessor.eventId &&
            item.event.reference.digest === predecessor.digest);
          if (!prior)
            incomplete("Same-instant FSA payroll predecessor is absent from the selected restricted work");
          const payroll = work.filter(descriptor => descriptor.operationClass === "cash_income_settlement" &&
            descriptor.occurrenceIdentity === signed.occurrenceId && descriptor.id === `cash-income:${wage.incomeId}:${signed.occurrenceId}` &&
            descriptor.sequencingInstant === due.eventAt);
          const state = operations.find(operation => operation.descriptor.id === `fsa-state:${stateEventId(prior.event)}`);
          if (payroll.length !== 1 || !state)
            incomplete("Authenticated FSA predecessor requires the exact prepared payroll occurrence");
          const previous = payrollPredecessors.get(payroll[0]!);
          if (previous !== undefined && previous !== state.descriptor.id)
            incomplete("Conflicting authenticated FSA payroll predecessors");
          payrollPredecessors.set(payroll[0]!, state.descriptor.id);
        }
      }
      const posted = new Set<string>();
      for (const s of cached === undefined ? sources : new Set(active.map(event => event.source))) {
        if (s.original.paidAt < period.end) {
          qualifyFsaCashOriginal(s, context);
          if (checkArchive(opening.state, s, s.original.paidAt < period.start)) posted.add(originalOperationId(s));
        }
        if ((!s.householdBank || s.deposit.status === "posted") && s.deposit.settledAt < period.end) {
          const receipt = qualifyFsaCashSource(s, context, format);
          const prior = opening.state.d2SettlementReceipts?.[receipt.id];
          if (prior) {
            if (!same(prior, receipt)) incomplete("Committed receipt differs from re-derived source");
            checkArchive(opening.state, s, true); posted.add(depositOperationId(s));
          } else if (s.deposit.settledAt < period.start)
            throw new FsaCashIncomplete("posted_journal_unavailable", "Past deposit is not canonically committed");
        }
      }
      if (attempt !== undefined && cached === undefined) catalogs.set(attempt, catalog);
      for (const e of active) {
        for (const other of active) if (other !== e && other.at === e.at
          && other.source.original.bankAccountId === e.source.original.bankAccountId
          && !precedes(other, e) && !precedes(e, other))
          incomplete("Unordered same-instant BANK use requires an authenticated source sequence");
        if (work.some(w => w.sequencingInstant === e.at
          && w.resourceAccesses.some(a => a.accountId === e.source.original.bankAccountId)))
          incomplete("Unrelated same-instant BANK work lacks a cross-source authenticated sequence");
        if (posted.has(e.id)) continue;
        const s = e.source, tx = e.role === "original" ? originalTransaction(s) : qualifyFsaCashSource(s, context, format).paymentTransaction;
        const traceRefs = tx.traceRefs ?? [];
        const dependencies = active.filter(other => other.at === e.at && precedes(other, e)
          && other.source.original.bankAccountId === s.original.bankAccountId && !posted.has(other.id)).map(other => other.id);
        if (e.role === "deposit" && !posted.has(originalOperationId(s))) dependencies.push(originalOperationId(s));
        operations.push({ descriptor: { id: e.id, domain: "fsa", operationClass: `fsa:${e.role}`,
          sequencingInstant: tx.date, dependsOn: [...new Set(dependencies)],
          resourceAccesses: [{ kind: "account_cash", accountId: s.original.bankAccountId, mode: e.role === "original" ? "consume" : "produce" }], traceRefs },
          execute: candidate => {
            if (binding !== undefined) observeFsaCashRunFrontier(binding);
            const ref = references.get(s.sourceId)!;
            const current = readFsaCashSource(ref.sourceId, ref.expectedSource, format, context);
            const bank = candidate.state.accounts[s.original.bankAccountId];
            if (!bank || bank.ownerId !== (current.householdBank ? current.original.householdId : current.original.personId) ||
                !["checking", "savings"].includes(bank.kind))
              incomplete("Exact source-owned checking/savings BANK required");
            const publication = current.householdBank && (e.role === "original"
              ? current.householdBank.originalContext : current.householdBank.settlementContext);
            if (current.householdBank && (!publication || publication.runId !== context.runId ||
                publication.asOf !== context.asOf || publication.dataCutoff !== context.dataCutoff))
              incomplete("Native FSA publication differs from the actual run context");
            let transaction: AccountingTransaction;
            if (e.role === "original") {
              qualifyFsaCashOriginal(current, context);
              if (current.restricted) {
                const plan = authoritativeFsaRestrictedPlan(candidate.state, current.original);
                if (!plan || plan.context.eventAt > e.at || plan.effect.kind === "close")
                  incomplete("Restricted FSA expense requires an actual active plan year");
              }
              if (checkArchive(candidate.state, current, false)) incomplete("Original became committed during this operation");
              if (!bank.cash.equals(current.original.bankCashBefore) || bank.cash.compare(current.original.amount) < 0)
                incomplete("Original expense must be funded at its actual payment time");
              transaction = originalTransaction(current);
              const registration = originalRegistration(current);
              if (registration.nativeHousehold) applyNativeHouseholdOriginalAtomically(candidate.state, transaction, registration, context);
              else if (current.restricted) applyRestrictedFsaMedicalOriginalAtomically(candidate.state, transaction, registration, context);
              else applyAccountingTransactionAtomically(candidate.state, transaction, registration);
            } else {
              checkArchive(candidate.state, current, true); checkHistory(candidate.state, current, catalog.receipts);
              if (current.restricted && current.restricted.context.runId !== context.runId)
                incomplete("Restricted reimbursement original belongs to a different run");
              const receipt = qualifyFsaCashSource(current, context, format);
              const result = applyD2SettlementAtomically(candidate.state, receipt, context);
              if (result.status === "incomplete") throw new FsaCashIncomplete(result.reason, current.sourceId);
              if (result.status !== "committed") incomplete("Unexpected concurrent deposit replay");
              transaction = receipt.paymentTransaction;
            }
            // Loss/amendment during posting fails the surrounding period candidate as well.
            const observed = readFsaCashSource(ref.sourceId, ref.expectedSource, format, context);
            if (observed.original.medicalService !== undefined) qualifyFsaMedicalService(observed.original, context);
            if (binding !== undefined) observeFsaCashRunFrontier(binding);
            const facts = coverage(catalog.coverageSources, period.end, input.forecastEnd ?? context.simulationEnd, unobservedFuture);
            if (tier === "summary") {
              const sink = new SummaryOperationSink(transaction.legs[0]!.amount.currency); sink.transaction(transaction);
              return { ...candidate, facts: { ...facts, summary: { evidence: sink.snapshot() } } };
            }
            return { ...candidate, facts: { ...facts, transactions: [transaction], traceRefs } };
          } });
      }
      operations.push({ descriptor: { id: `fsa-cash:coverage:${period.start}`, domain: "fsa", operationClass: "fsa:coverage",
        sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
        execute: candidate => {
          if (binding !== undefined) observeFsaCashRunFrontier(binding);
          return { ...candidate, facts: coverage(catalog.coverageSources, period.end, input.forecastEnd ?? context.simulationEnd, unobservedFuture) };
        } });
      return { id: participantId, operations };
    },
    observe: (descriptor, _facts, runtime, observation) => {
      const attempt = observation === undefined ? undefined : fsaCashPreparationAttempt(observation);
      const catalog = attempt === undefined ? undefined : catalogs.get(attempt);
      const events = catalog === undefined ? input.sources.flatMap(r => eventsFor(readFsaCashSource(r.sourceId, r.expectedSource, format)))
        : catalog.instants.get(descriptor.sequencingInstant) ?? [];
      if (!events.some(e => e.id === descriptor.id) && events.some(e => e.at === descriptor.sequencingInstant
        && descriptor.resourceAccesses.some(a => a.accountId === e.source.original.bankAccountId)))
        incomplete("Another participant used BANK at an unordered FSA instant");
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.add(participant);
  participantOriginals.set(participant, context => input.sources.map(r => readFsaCashSource(r.sourceId, r.expectedSource, format, context)));
  return participant;
}
installFsaCashFactoryAuthority({ owns: participant => ownedParticipants.has(participant),
  observe: (participant, context, period, committed) => runSources.get(participant)?.(context, period, committed),
  verifyIndependence: verifyExpenseIndependence,
  payrollPredecessor: descriptor => payrollPredecessors.get(descriptor) });
registerHouseholdParticipantCodec({ codec, restore: value => createFsaCashParticipant(value as FsaCashInput), owns: ownsFsaCashParticipant });
registerHouseholdParticipantCodec({ codec: legacyFsaCashCodec, restore: value => createParticipant(value as FsaCashInput, "v1"), owns: ownsFsaCashParticipant });
registerHouseholdParticipantCodec({ codec: runCodec, restore: value => createRunBoundFsaCashParticipant(value as FsaCashRunConfiguration), owns: ownsRunBoundFsaCash });

export function attachFsaCash(kernel: CompiledHouseholdKernel, input: FsaCashInput): CompiledHouseholdKernel {
  const forecastEnd = kernel.horizon.periods.at(-1)?.end;
  if (forecastEnd === undefined) incomplete("FSA cash requires an explicit compiled forecast horizon");
  // The compiled kernel, never the caller, owns the true full forecast boundary.
  const participant = createFsaCashParticipant({ sources: input.sources, forecastEnd }), existing = kernel.executable.participants ?? [];
  const prior = existing.find(p => p.id === participant.id);
  if (prior && (prior.version !== participant.version || !same(prior.economicInputs, participant.economicInputs)))
    incomplete("Changed source references cannot replace an attached participant");
  return prior ? kernel : applyHouseholdExecutionOverlay(kernel, { participants: [...existing, participant] });
}
