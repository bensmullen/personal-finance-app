import type { HouseholdForecastPoint, PersonalHouseholdForecastReadModel } from "./householdProjection.js";
import { householdWithdrawalRows, householdBenefitRows, issuerCardMinimumDto, observeRestoredHouseholdSourceSet, restoreHouseholdForecastEvidence } from "./householdProjection.js";
import type { PortableModelEnvelope } from "../model/modelVersion.js";
import { hasBoundConsumerDebt, hasBoundRetirementBenefits, hasBoundFixedIncome, hasBoundRetirementCash, restorePortableHouseholdReplayArtifact, type PortableHouseholdReplayArtifact,
  type ReplayRestoreObserver } from "../simulation/r3/replayArtifact.js";
import { captureRestoredHouseholdSourceObservation, observeHouseholdForecastSources, replayHouseholdWindowEvidence, householdReplayCheckpointSelection } from "../simulation/householdExecution.js";
import { canonicalSerialize } from "../simulation/run.js";
import type { ConsumerDebtPostingEvidence, D2PostingRegistration, EducationCashPosting, EducationRothPosting, IraConversionPosting,
  RetirementDistributionRecord, WorkplaceCashPosting } from "../state/index.js";
import { instant } from "../time/index.js";
import { Currency, Money, decimal, RoundingPolicy } from "../values/index.js";
import { createForecastDiagnosticEquality, createForecastDiagnosticTransport, validateForecastCatalogTable, type ForecastCatalogTable } from "./forecastDiagnosticTransport.js";
import { ownsRunBoundFsaCash } from "../simulation/d2/integration/fsaCash/index.js";
import { qualifyMedicareRouteOriginal } from "../simulation/d2/integration/medicareRoutes/index.js";
import { ownsHouseholdFixedIncome, type HouseholdFixedIncomeSelection } from "../simulation/d2/fixedIncome/household.js";
import { readCommittedFixedIncomeEvents, fsaPayrollPostingEvidence } from "../state/index.js";

/** Immutable proof transport; financial restoration stays application-owned. */
export type HouseholdEvidenceProof = PortableHouseholdReplayArtifact;
export type { ReplayRestoreMeasurement } from "../simulation/r3/replayArtifact.js";
export type { HouseholdReplayVerificationCounts } from "../simulation/householdExecution.js";
export type HouseholdEvidencePhase = Parameters<NonNullable<import("../simulation/r3/replayArtifact.js").ReplayRestoreObserver["phase"]>>[0]
  | "catalog_validation_started" | "catalog_validated" | "qualification_started" | "retirement_index_created" | "qualification_validated"
  | import("../simulation/householdExecution.js").HouseholdReplayPhase | "replay_cached";
export interface HouseholdEvidenceObserver extends ReplayRestoreObserver {
  readonly phase?: (phase: HouseholdEvidencePhase, counts?: import("../simulation/householdExecution.js").HouseholdReplayVerificationCounts) => void;
  /** For the worker's private model snapshot, after independent restore admission. */
  readonly sourceAdmitted?: (reobserve: (() => void) | undefined) => void;
}
function evidencePhase(observer: HouseholdEvidenceObserver | undefined, phase: HouseholdEvidencePhase): void {
  try { observer?.phase?.(phase); } catch { /* Observation never changes source validation. */ }
}
export interface HouseholdEvidenceMeasurements {
  readonly restore?: import("../simulation/r3/replayArtifact.js").ReplayRestoreMeasurement;
  readonly startIndex: number;
  readonly selectedMonths: number;
  readonly checkpointCount: number;
  readonly retainedCheckpointStates: number;
  readonly selectedCheckpointIndex: number;
  readonly replayPrefixMonths: number;
  readonly restoreAndSourceValidationMs?: number;
  readonly replayAndProjectionMs?: number;
  readonly workerHeapAfterBytes?: number;
}
export interface HouseholdEvidenceSelection {
  readonly operation: "monthly_evidence" | "mortgage_evidence";
  readonly startIndex: number;
  readonly liabilityId: string;
}

export interface HouseholdEvidenceRequest extends HouseholdEvidenceSelection {
  readonly points: readonly HouseholdForecastPoint[];
  readonly fingerprint: string;
}

type EvidenceBasis = ReturnType<typeof restorePortableHouseholdReplayArtifact>;
type WindowReplay = ReturnType<typeof replayHouseholdWindowEvidence>;
type EvidenceReplay = WindowReplay["result"];
type EvidenceTransaction = EvidenceReplay["periods"][number]["transactions"][number];
type BenefitJournalEvidence = { readonly family: "ssa" | "pension"; readonly personId: string; readonly withholding: Money };
function treasuryRows(basis: EvidenceBasis, state: EvidenceReplay["state"], start: string, end: string) {
  return (basis.replay.kernel.executable.participants ?? []).filter(ownsHouseholdFixedIncome).flatMap(participant => {
    const input = participant.economicInputs as HouseholdFixedIncomeSelection;
    const selected = input.events.filter(item => {
      const date = item.family === "tips" ? item.binding.event.effectiveAt : item.binding.effectiveAt;
      return date >= start.slice(0, 10) && date < end.slice(0, 10);
    });
    return readCommittedFixedIncomeEvents(state, selected, input.run).flatMap(event => event.effects.map(effect => {
      const federal = effect.taxCharacter.find(row => row.jurisdiction === "US");
      return { date: event.effectiveAt, family: event.family, holding: event.identity.holdingId,
        kind: effect.kind, id: effect.operationId, cash: effect.cashDelta.amount.toString(),
        basisChange: effect.basisDelta.amount.toString(), assetChange: effect.assetDelta.amount.toString(),
        federal: federal && { taxable: federal.taxable.amount.toString(), character: federal.incomeCharacter } };
    }));
  });
}

function selectedHealthRows(state: EvidenceReplay["state"], keys: WindowReplay["healthKeys"], start: string, end: string) {
  const thisMonth = (at: string) => at >= start && at < end;
  const entitlements = keys.fsa.map(key => state.fsaRestrictedEvents![key]!).filter(row => thisMonth(row.context.eventAt))
    .sort((a, b) => a.context.eventAt.localeCompare(b.context.eventAt) || a.ordinal - b.ordinal)
    .map(({ reference, effect, balance, context }) => ({
      personId: reference.scope.personId, date: context.eventAt, kind: effect.kind,
      remaining: balance.currentRemaining.amount.toString(), prior: balance.priorRemaining.amount.toString(),
      ...(effect.kind === "close" ? { forfeited: effect.forfeiture.amount.toString(), carry: effect.transfer?.amount.amount.toString() } : {}),
      ...("amount" in effect ? { amount: effect.amount.amount.toString() } : {}),
    }));
  const due = keys.medicare.map(key => state.medicareRouteDueCoverage![key]!).filter(row => thisMonth(row.eventAt));
  const premiums = due.flatMap(row => {
    if (row.kind === "inventory") return [{ date: row.eventAt, kind: row.kind, personId: String(row.personId),
      excluded: row.excluded.map(item => item.part) }];
    return [];
  });
  // A monthly inventory alone is not a settlement. Join only its reverified
  // parts to the corresponding committed outcomes in this replay window.
  const parts = [...new Set(due.filter(row => row.kind !== "inventory").map(row => row.monthKey))].flatMap(key => {
    const month = state.medicareRouteMonths?.[key];
    if (!month) throw new Error("Medicare coverage has no matching month.");
    const { asOf, dataCutoff } = month.reference.query;
    const original = qualifyMedicareRouteOriginal(month.reference, { asOf, dataCutoff });
    const rows = original.inventory.obligations.flatMap(part => {
      const result = due.find(row => row.monthKey === key && row.kind !== "inventory" &&
        (row.kind === "ssa" ? row.positivePartClaimIds.some(id => id === part.claimId) : row.claimId === part.claimId));
      if (!result || result.kind === "inventory") return [];
      return [{ date: result.eventAt, personId: part.personId, kind: result.kind, part: part.part,
        amount: part.memberObligation.amount.toString(), surcharge: part.surcharge.amount.toString(),
        bank: part.route.kind === "BANK" ? part.route.accountId : undefined }];
    });
    original.verify();
    return rows;
  });

  return { entitlements, premiums, parts };
}

type EvidenceWindow = {
  readonly treasury: ReturnType<typeof treasuryRows>;
  readonly healthRows: ReturnType<typeof selectedHealthRows>;
  readonly periods: EvidenceReplay["periods"]; readonly closingLiabilities: EvidenceReplay["state"]["liabilities"];
  readonly cashAtClose: (period: EvidenceReplay["periods"][number], id: string) => Money | undefined;
  readonly consumerDebtFor: (transaction: EvidenceTransaction) => ConsumerDebtPostingEvidence | undefined;
  readonly fsaRoleFor: (transaction: EvidenceTransaction) => D2PostingRegistration["role"] | undefined;
  readonly fsaPayrollFor: (transaction: EvidenceTransaction) => string | undefined;
  readonly aftertaxPremiumFor: (transaction: EvidenceTransaction) => boolean;
  readonly benefitFor: (transaction: EvidenceTransaction) => BenefitJournalEvidence | undefined;
  readonly retirementFor: (transaction: EvidenceTransaction) => RetirementDistributionRecord | undefined;
  readonly lifecycleFor: (transaction: EvidenceTransaction) => EducationCashPosting | EducationRothPosting | WorkplaceCashPosting | IraConversionPosting | undefined };
type JournalWindow = Omit<EvidenceWindow, "closingLiabilities">;
// At most 24 detailed periods per verified source. Keep only the closing loan
// balances, not the replay's full closing state or identity/posting archives.
// Readers restore/check the exact portable wire before looking up this cache.
const evidenceWindows = new WeakMap<EvidenceBasis, Map<string, EvidenceWindow>>();
const evidenceCatalogs = new WeakMap<EvidenceBasis, ReadonlySet<string>>();

// Key only by the private forecast returned after portable wire and source
// admission. Never cache caller points, source permission or the archive.
// Both kinds of retirement payments share this index across warm selections.
const retirementIndexes = new WeakMap<EvidenceBasis, {
  readonly benefits: ReturnType<typeof householdBenefitRows>;
  readonly withdrawals: ReturnType<typeof householdWithdrawalRows>;
}>();
function retirementIndex(original: EvidenceBasis, observation?: HouseholdEvidenceObserver) {
  const prior = retirementIndexes.get(original);
  if (prior) return prior;
  const index = { benefits: householdBenefitRows(original), withdrawals: householdWithdrawalRows(original) };
  retirementIndexes.set(original, index);
  if (hasBoundRetirementBenefits(original.replay.kernel.executable) || hasBoundRetirementCash(original.replay.kernel.executable))
    evidencePhase(observation, "retirement_index_created");
  return index;
}

function evidenceWindow(basis: EvidenceBasis, start: string, end: string, observation?: HouseholdEvidenceObserver): EvidenceWindow {
  const selected = basis.periods.filter(period => period.period.start >= start && period.period.end <= end);
  if (!selected.length || selected.length > 12 || selected[0]!.period.start !== start || selected.at(-1)!.period.end !== end)
    throw new Error("Evidence requires one to twelve aligned source periods");
  const key = `${start}:${end}`;
  const cache = evidenceWindows.get(basis) ?? new Map<string, EvidenceWindow>();
  const cached = cache.get(key);
  if (cached) { cache.delete(key); cache.set(key, cached); evidencePhase(observation, "replay_cached"); observeHouseholdForecastSources(basis); return cached; }
  const { result: replay, healthKeys } = replayHouseholdWindowEvidence(basis, { start: instant(start), end: instant(end) }, undefined,
    (phase, counts) => { try { observation?.phase?.(phase, counts); } catch { /* Observation only. */ } });
  const debt = new WeakMap<EvidenceTransaction, ConsumerDebtPostingEvidence>();
  const fsa = new WeakMap<EvidenceTransaction, D2PostingRegistration["role"]>();
  const fsaPayroll = new WeakMap<EvidenceTransaction, string>();
  const aftertaxPremiums = new WeakSet<EvidenceTransaction>();
  const benefits = new WeakMap<EvidenceTransaction, BenefitJournalEvidence>();
  const retirement = new WeakMap<EvidenceTransaction, RetirementDistributionRecord>();
  const lifecycle = new WeakMap<EvidenceTransaction, EducationCashPosting | EducationRothPosting | WorkplaceCashPosting | IraConversionPosting>();
  for (const period of replay.periods) for (const transaction of period.transactions) {
    const proof = replay.state.d2PostedTransactions?.[transaction.id];
    if (!proof) continue;
    const registration = proof.registration;
    if (registration.kind === "retirement_cash_distribution") {
      if (canonicalSerialize(transaction) !== canonicalSerialize(proof.transaction)) throw new Error("Selected retirement cash differs from its admitted journal");
      retirement.set(transaction, registration.distribution);
    }
    if (registration.kind === "education_529_cash" || registration.kind === "education_529_roth" ||
        registration.kind === "workplace_cash_original" || registration.kind === "ira_conversion_original") {
      if (canonicalSerialize(transaction) !== canonicalSerialize(proof.transaction)) throw new Error("Selected lifecycle movement differs from its admitted journal");
      lifecycle.set(transaction, registration.kind === "workplace_cash_original" ? registration.workplace :
        registration.kind === "ira_conversion_original" ? registration.conversion : registration.education);
    }
    if (registration.kind === "ssa_medicare_payment" || registration.kind === "household_domain" && registration.evidence.pension !== undefined) {
      if (canonicalSerialize(transaction) !== canonicalSerialize(proof.transaction)) throw new Error("Selected benefit differs from its admitted journal");
      const withholding = registration.kind === "ssa_medicare_payment"
        ? replay.state.ssaMedicarePayments?.[registration.paymentKey]?.payable.taxWithholding.amount
        : registration.evidence.pension!.withholding.reduce((sum, row) => sum.plus(row.amount), Money.zero(transaction.legs[0]!.amount.currency));
      if (withholding === undefined) throw new Error("Missing admitted benefit withholding");
      benefits.set(transaction, { family: registration.kind === "ssa_medicare_payment" ? "ssa" : "pension", personId: registration.personId, withholding });
    }
    if (registration.kind === "household_domain" && registration.evidence.originals.some(witness => witness.original.family === "health_premium")) {
      if (canonicalSerialize(transaction) !== canonicalSerialize(proof.transaction))
        throw new Error("Selected premium does not match its admitted journal");
      aftertaxPremiums.add(transaction);
    }
    if (registration.kind === "household_domain" && registration.evidence.version === "household-domain-posting/v3") {
      const posted = fsaPayrollPostingEvidence(replay.state, transaction.id, basis.replay.runContext);
      if (!posted || canonicalSerialize(transaction) !== canonicalSerialize(posted.payroll.final))
        throw new Error("Selected FSA payroll does not match its admitted journal");
      const leg = posted.payroll.final.legs.find(leg => leg.type === "expense" && leg.posting === "debit" &&
        leg.amount.equals(posted.payroll.amount) && !posted.payroll.original.legs.some(original => original.type === "expense" && original.entityId === leg.entityId));
      if (posted.payroll.amount.isPositive()) {
        if (leg?.type !== "expense" || !leg.entityId) throw new Error("Missing actual FSA payroll funding expense");
        fsaPayroll.set(transaction, leg.entityId);
      }
    }
    if (registration.kind !== "consumer_debt_original" && registration.kind !== "fsa_paid_reimbursement") continue;
    if (canonicalSerialize(transaction) !== canonicalSerialize(proof.transaction))
      throw new Error("Selected transaction does not match its admitted journal");
    if (registration.kind === "consumer_debt_original") debt.set(transaction, registration.evidence);
    else fsa.set(transaction, registration.role);
  }
  // Work backwards only through this verified window. A monthly lookup may
  // reuse a multi-month mortgage window, whose final cash belongs to a later month.
  const balances = new Map<string, Money>();
  const closes = new WeakMap<EvidenceReplay["periods"][number], Map<string, Money>>();
  for (const period of [...replay.periods].reverse()) {
    const close = new Map<string, Money>();
    for (const tx of period.transactions) for (const leg of tx.legs) if (leg.type === "cash") {
      const after = balances.get(leg.accountId) ?? replay.state.accounts[leg.accountId]?.cash;
      if (!after) continue;
      if (!close.has(leg.accountId)) close.set(leg.accountId, after);
      balances.set(leg.accountId, leg.posting === "debit" ? after.minus(leg.amount) : after.plus(leg.amount));
    }
    closes.set(period, close);
  }
  const boundedReplay = Object.freeze({ cashAtClose: (period: EvidenceReplay["periods"][number], id: string) => closes.get(period)?.get(id), treasury: treasuryRows(basis, replay.state, start, end), healthRows: selectedHealthRows(replay.state, healthKeys, start, end), periods: replay.periods, closingLiabilities: replay.state.liabilities,
    consumerDebtFor: (transaction: EvidenceTransaction) => debt.get(transaction),
    fsaRoleFor: (transaction: EvidenceTransaction) => fsa.get(transaction),
    fsaPayrollFor: (transaction: EvidenceTransaction) => fsaPayroll.get(transaction),
    aftertaxPremiumFor: (transaction: EvidenceTransaction) => aftertaxPremiums.has(transaction),
    benefitFor: (transaction: EvidenceTransaction) => benefits.get(transaction),
    retirementFor: (transaction: EvidenceTransaction) => retirement.get(transaction),
    lifecycleFor: (transaction: EvidenceTransaction) => lifecycle.get(transaction) });
  if (cache.size === 2) cache.delete(cache.keys().next().value!);
  cache.set(key, boundedReplay);
  evidenceWindows.set(basis, cache);
  return boundedReplay;
}

/** Monthly and mortgage readers share only already verified original detail. */
export function householdEvidenceMonth(basis: EvidenceBasis, start: string, end: string,
  observation?: HouseholdEvidenceObserver): EvidenceReplay["periods"];
export function householdEvidenceMonth(basis: EvidenceBasis, start: string, end: string,
  observation: HouseholdEvidenceObserver | undefined, selection: "with_journal"): JournalWindow;
export function householdEvidenceMonth(basis: EvidenceBasis, start: string, end: string,
  observation?: HouseholdEvidenceObserver, selection?: "with_journal") {
  const evidence = householdEvidenceMonthWithJournal(basis, start, end, observation);
  return selection === "with_journal" ? evidence : evidence.periods;
}

function householdEvidenceMonthWithJournal(basis: EvidenceBasis, start: string, end: string, observation?: HouseholdEvidenceObserver):
  JournalWindow {
  for (const boundedReplay of evidenceWindows.get(basis)?.values() ?? []) {
    const period = boundedReplay.periods.find(period => period.period.start === start && period.period.end === end);
    if (period) {
      evidencePhase(observation, "replay_cached");
      observeHouseholdForecastSources(basis);
      return { periods: Object.freeze([period]), cashAtClose: boundedReplay.cashAtClose, healthRows: boundedReplay.healthRows, treasury: boundedReplay.treasury,
        consumerDebtFor: boundedReplay.consumerDebtFor, fsaRoleFor: boundedReplay.fsaRoleFor,
        fsaPayrollFor: boundedReplay.fsaPayrollFor, aftertaxPremiumFor: boundedReplay.aftertaxPremiumFor, benefitFor: boundedReplay.benefitFor,
        retirementFor: boundedReplay.retirementFor, lifecycleFor: boundedReplay.lifecycleFor };
    }
  }
  const { closingLiabilities: _closingLiabilities, ...journal } = evidenceWindow(basis, start, end, observation);
  return journal;
}

export function householdEvidenceProof(points: readonly HouseholdForecastPoint[]): HouseholdEvidenceProof | undefined {
  return (points[0]?.traceRefs.find(ref => ref.replayArtifact !== undefined)?.replayArtifact as { basis?: HouseholdEvidenceProof } | undefined)?.basis;
}

export function householdEvidenceSelectionMeasurements(proof: HouseholdEvidenceProof, selection: HouseholdEvidenceSelection, selectedMonths: number, model?: PortableModelEnvelope) {
  return evidenceSelectionMeasurements(restoreHouseholdForecastEvidence(proof, model), selection.startIndex, selectedMonths);
}

function evidenceSelectionMeasurements(basis: EvidenceBasis, startIndex: number, selectedMonths: number) {
  const start = basis.periods[startIndex]?.period.start;
  if (!start || selectedMonths < 1 || selectedMonths > 12) throw new Error("Unavailable evidence selection");
  return Object.freeze({ startIndex, selectedMonths, ...householdReplayCheckpointSelection(basis, start) });
}

/** Explicit engineering-validation seam: transport a v3 proof cold, then restore
 * the identical object warm. It never runs another full-horizon forecast and
 * never returns/logs catalogs, personal facts or checkpoint state. */
export function measureHouseholdCheckpointRestoration(proof: HouseholdEvidenceProof, now: () => number, model?: PortableModelEnvelope): {
  readonly cold: import("../simulation/r3/replayArtifact.js").ReplayRestoreMeasurement;
  readonly warm: import("../simulation/r3/replayArtifact.js").ReplayRestoreMeasurement;
  readonly cloneMs: number;
} {
  const started = now();
  const transported = structuredClone(proof);
  const cloneMs = now() - started;
  const measurements: import("../simulation/r3/replayArtifact.js").ReplayRestoreMeasurement[] = [];
  const observer = { now, includeCheckpointBytes: true, record: (measurement: import("../simulation/r3/replayArtifact.js").ReplayRestoreMeasurement) => { measurements.push(measurement); } };
  restoreHouseholdForecastEvidence(transported, model, observer);
  restoreHouseholdForecastEvidence(transported, model, observer);
  if (measurements[0]?.cache !== "cold" || measurements[1]?.cache !== "warm") throw new Error("Independent cold/warm restore measurement unavailable");
  return Object.freeze({ cold: measurements[0], warm: measurements[1], cloneMs });
}

/** Strip repeated attachments without restoring financial state on the UI thread. */
export function boundedEvidencePoints(source: PersonalHouseholdForecastReadModel, selection: HouseholdEvidenceSelection) {
  if (source.status === "unavailable" || !Number.isSafeInteger(selection.startIndex) || selection.startIndex < 0) throw new Error("Unavailable evidence");
  const points = source.points.slice(selection.startIndex, selection.startIndex + (selection.operation === "monthly_evidence" ? 1 : 12));
  if (!points.length) throw new Error("Unavailable period");
  const basis = householdEvidenceProof(points);
  if (!basis) throw new Error("Unavailable proof");
  return { basis, points: points.map(point => ({ ...point, traceRefs: point.traceRefs.map(ref => {
    if (ref.replayArtifact === undefined) return ref;
    const { basis: attached, ...address } = ref.replayArtifact as { basis: HouseholdEvidenceProof; start: string; end: string };
    if (!attached || attached !== basis && (attached.version !== basis.version || attached.integrity !== basis.integrity || attached.encoded !== basis.encoded)) throw new Error("Mismatched proof");
    return { ...ref, replayArtifact: address };
  }) })) };
}

/** Authenticate checkpoints and exact original indices before reattaching proof.
 * Call in the worker; application readers retain ownership of financial replay. */
export function restoreHouseholdEvidencePoints(basis: HouseholdEvidenceProof, selection: HouseholdEvidenceSelection,
  points: readonly HouseholdForecastPoint[], fingerprint: string, catalogs?: ForecastCatalogTable,
  observation?: HouseholdEvidenceObserver, model?: PortableModelEnvelope): readonly HouseholdForecastPoint[] {
  return restoreHouseholdEvidenceSelection(basis, selection, points, fingerprint, catalogs, observation, model).points;
}

/** Returns structural measurements from the very basis that admitted these points. */
export function restoreHouseholdEvidenceSelection(basis: HouseholdEvidenceProof, selection: HouseholdEvidenceSelection,
  points: readonly HouseholdForecastPoint[], fingerprint: string, catalogs?: ForecastCatalogTable,
  observation?: HouseholdEvidenceObserver, model?: PortableModelEnvelope) {
  const { startIndex, operation } = selection;
  const { version, encoded, integrity } = basis;
  const assertProof = () => {
    if (basis.version !== version || basis.encoded !== encoded || basis.integrity !== integrity)
      throw new Error("Evidence proof changed during selection");
  };
  if (!Number.isSafeInteger(startIndex) || startIndex < 0 || points.length < 1 ||
    points.length > (operation === "monthly_evidence" ? 1 : 12)) throw new Error("Unavailable evidence window");
  points = points.slice();
  const original = restoreHouseholdForecastEvidence(basis, model, observation);
  const reobserveConsumerDebt = (hasBoundConsumerDebt(original.replay.kernel.executable) || hasBoundRetirementBenefits(original.replay.kernel.executable) || hasBoundFixedIncome(original.replay.kernel.executable) ||
    hasBoundRetirementCash(original.replay.kernel.executable) ||
    original.replay.kernel.executable.participants?.some(ownsRunBoundFsaCash)) ? () => {
    assertProof();
    observeHouseholdForecastSources(original);
    assertProof();
  } : undefined;
  if (observation?.sourceAdmitted) {
    const observeSources = reobserveConsumerDebt === undefined ? undefined : captureRestoredHouseholdSourceObservation(original);
    observation.sourceAdmitted(observeSources === undefined ? undefined : () => {
      assertProof();
      observeRestoredHouseholdSourceSet(original.replay.runContext);
      observeSources();
      assertProof();
    });
  }
  const source = { runId: String(original.runMetadata.runId), inputFingerprint: String(original.runMetadata.inputFingerprint) };
  if (catalogs) {
    evidencePhase(observation, "catalog_validation_started");
    validateForecastCatalogTable(catalogs, source);
    const canonicalCatalogs = evidenceCatalogs.get(original) ?? (() => {
      const contents = new Set<string>();
      for (const participant of original.replay.kernel.executable.participants ?? []) {
        if (participant.id !== "tax" || !participant.portableCodec?.startsWith("household-tax/")) continue;
        const inputs = participant.economicInputs as { readonly catalogFingerprint?: unknown };
        if (typeof inputs.catalogFingerprint === "string") contents.add(inputs.catalogFingerprint);
      }
      if (!contents.size) for (const period of original.periods) for (const output of Object.values(period.outputCapabilities ?? {}))
        for (const item of output.diagnostics) if (item.projectedLaw) contents.add(item.projectedLaw.catalogFingerprint);
      evidenceCatalogs.set(original, contents);
      return contents;
    })();
    if (catalogs.entries.some(entry => !canonicalCatalogs.has(entry.content)))
      throw new Error("Mismatched canonical catalog content");
    evidencePhase(observation, "catalog_validated");
  }
  const transport = createForecastDiagnosticTransport(source, catalogs?.entries.map(entry => entry.content));
  const equalCapabilities = createForecastDiagnosticEquality();
  const selectedPeriod = (point: HouseholdForecastPoint, index: number) => {
    const period = original.periods[startIndex + index];
    if (!period || period.period.start !== point.periodStart || period.period.end !== point.periodEnd) throw new Error("Mismatched period index");
    return period;
  };
  points.forEach(selectedPeriod);
  evidencePhase(observation, "qualification_started");
  const { benefits, withdrawals } = retirementIndex(original, observation);
  points.forEach((point, index) => {
    const period = selectedPeriod(point, index);
    const canonical = period.outputCapabilities;
    if (canonicalSerialize(period.issuerCardMinimums?.map(issuerCardMinimumDto) ?? null) !== canonicalSerialize(point.issuerCardMinimums ?? null))
      throw new Error("Selected issuer minimum evidence differs from authenticated replay");
    if (canonicalSerialize(benefits.get(point.periodStart.slice(0, 7)) ?? null) !== canonicalSerialize(point.benefitIncome ?? null))
      throw new Error("Selected benefit evidence differs from authenticated replay");
    if (canonicalSerialize(withdrawals.get(point.periodStart.slice(0, 7)) ?? null) !== canonicalSerialize(point.retirementPayments ?? null))
      throw new Error("Selected distribution differs from authenticated replay");
    if (catalogs && !equalCapabilities(canonical === undefined ? null : transport.capabilities(canonical), point.outputCapabilities ?? null))
      throw new Error("Mismatched output capability qualification");
    if (!catalogs && Object.values(point.outputCapabilities ?? {}).some(output => output.diagnostics.some((item: import("./forecastDiagnosticTransport.js").ForecastTaxDiagnostic) => item.projectedLaw !== undefined)))
      throw new Error("Missing source catalog");
  });
  const restored = points.map(point => ({ ...point, traceRefs: point.traceRefs.map(ref => {
    if (ref.replayArtifact === undefined) return ref;
    const address = ref.replayArtifact as { start: string; end: string };
    if (address.start !== point.periodStart || address.end !== point.periodEnd ||
      ref.traceId !== `household:replay:${original.runMetadata.inputFingerprint}:${address.start}:${address.end}`) throw new Error("Mismatched source identity");
    return { ...ref, replayArtifact: { ...address, basis } };
  }) }));
  evidencePhase(observation, "qualification_validated");
  if (restored[0]!.traceRefs.find(ref => ref.replayArtifact !== undefined)?.traceId !== fingerprint) throw new Error("Mismatched forecast identity");
  const measurements = evidenceSelectionMeasurements(original, startIndex, restored.length);
  observeHouseholdForecastSources(original);
  assertProof();
  return { points: restored, measurements, original, version, assertProof, reobserveConsumerDebt };
}

export interface MortgageMonth {
  readonly start: string;
  readonly end: string;
  readonly currency: string;
  readonly openingPrincipal: string;
  readonly endingPrincipal: string;
  readonly interestPaid: string;
  readonly scheduledPrincipalPaid: string;
  readonly extraPrincipalPaid: string;
  readonly scheduledDue: string;
  readonly interestAccrued: string;
  readonly funding: string;
  readonly extraFunding: string;
  readonly sourceIds: readonly string[];
  readonly accountIds: readonly string[];
  readonly reconciled: boolean;
}
export interface MortgageWindow {
  readonly fingerprint: string;
  readonly loanId: string;
  readonly liabilityId: string;
  readonly start: string;
  readonly end: string;
  readonly forecastStart: string;
  readonly rows: readonly MortgageMonth[];
  readonly status: "current" | "incomplete";
}

export interface LiabilityBalanceWindow {
  readonly status: "current" | "incomplete";
  readonly opening: { readonly at: string; readonly amount: string; readonly currency: string; readonly supported: boolean };
  readonly rows: readonly { readonly start: string; readonly end: string; readonly amount: string; readonly currency: string; readonly supported: boolean }[];
}

/** Reconciled household liabilities, never a sum reconstructed from mortgage bars. */
export function inspectLiabilityBalanceWindow(forecast: PersonalHouseholdForecastReadModel, startIndex: number): LiabilityBalanceWindow {
  if (forecast.status === "unavailable") throw new Error(forecast.message);
  if (!Number.isSafeInteger(startIndex) || startIndex < 0 || startIndex >= forecast.points.length) throw new Error("Select a supported liability window.");
  const points = forecast.points.slice(startIndex, startIndex + 12);
  const opening = startIndex === 0 ? forecast.openingSnapshot : forecast.points[startIndex - 1]!;
  const currency = opening.totalLiabilities.currency;
  const openingSupported = opening.outputCapabilities?.totalLiabilities?.status !== "incomplete" &&
    (startIndex === 0 || forecast.points[startIndex - 1]!.periodEnd === points[0]!.periodStart);
  const rows = points.map((point, index) => ({ start: point.periodStart, end: point.periodEnd,
    amount: point.totalLiabilities.amount, currency: point.totalLiabilities.currency,
    supported: openingSupported &&
      point.outputCapabilities?.totalLiabilities?.status !== "incomplete" && point.totalLiabilities.currency === currency &&
      (index === 0 || points[index - 1]!.periodEnd === point.periodStart) }));
  return { opening: { at: points[0]!.periodStart, ...opening.totalLiabilities, supported: openingSupported }, rows,
    status: forecast.status === "incomplete" || rows.some(row => !row.supported) ? "incomplete" : "current" };
}

/** Percent of this viewport's maximum; money stays exact outside SVG/CSS coordinates. */
export function liabilityBalanceCoordinates(rows: LiabilityBalanceWindow["rows"]) {
  const maximum = rows.reduce((max, row) => row.supported && decimal(row.amount).compare(max) > 0 ? decimal(row.amount) : max, decimal("0"));
  return rows.map(row => row.supported && maximum.isPositive()
    ? Number(decimal(row.amount).dividedBy(maximum, new RoundingPolicy(8, "half_even")).times(decimal("100")).toString()) : 0);
}

/** Reads one explicit viewport. All financial amounts come from committed replay. */
export function inspectMortgageWindow(points: readonly HouseholdForecastPoint[], liabilityId: string,
  observation?: HouseholdEvidenceObserver, model?: PortableModelEnvelope): MortgageWindow {
  return projectMortgageWindow(points, liabilityId, observation, model);
}

/** Worker composition keeps the decoded basis inside the application reader. */
export function inspectSelectedMortgageWindow(proof: HouseholdEvidenceProof, request: HouseholdEvidenceRequest,
  catalogs: ForecastCatalogTable | undefined, observation: HouseholdEvidenceObserver, model: PortableModelEnvelope | undefined,
  onRestored: (measurements: HouseholdEvidenceMeasurements, reobserveConsumerDebt?: () => void) => void): MortgageWindow {
  const liabilityId = request.liabilityId;
  const { points, measurements, original, version, assertProof, reobserveConsumerDebt } = restoreHouseholdEvidenceSelection(proof, request, request.points,
    request.fingerprint, catalogs, observation, model);
  onRestored(measurements, reobserveConsumerDebt);
  reobserveConsumerDebt?.();
  assertProof();
  const mortgageWindow = projectMortgageWindow(points, liabilityId, { ...observation, record() {} }, model,
    version === "household-replay/v4" || reobserveConsumerDebt !== undefined ? original : undefined);
  assertProof();
  reobserveConsumerDebt?.();
  return mortgageWindow;
}

function projectMortgageWindow(points: readonly HouseholdForecastPoint[], liabilityId: string,
  observation?: HouseholdEvidenceObserver, model?: PortableModelEnvelope, admitted?: EvidenceBasis): MortgageWindow {
  if (points.length < 1 || points.length > 12) throw new Error("Select between one and twelve modeled months.");
  const addresses = points.map((point, index) => {
    const ref = point.traceRefs.find(value => value.replayArtifact !== undefined);
    const address = ref?.replayArtifact as { basis: PortableHouseholdReplayArtifact; start: string; end: string } | undefined;
    if (!address || address.start !== point.periodStart || address.end !== point.periodEnd ||
      index > 0 && points[index - 1]!.periodEnd !== point.periodStart) throw new Error("Mortgage evidence has a missing or mismatched period. Update the forecast.");
    return { address, traceId: ref!.traceId };
  });
  const artifact = addresses[0]!.address.basis;
  if (addresses.some(({ address }) => address.basis.version !== artifact.version || address.basis.encoded !== artifact.encoded || address.basis.integrity !== artifact.integrity))
    throw new Error("Mortgage evidence belongs to different forecast sources.");
  const basis = admitted ?? restoreHouseholdForecastEvidence(artifact, model, observation);
  const fingerprint = String(basis.runMetadata.inputFingerprint);
  if (addresses.some(({ address, traceId }) => traceId !== `household:replay:${fingerprint}:${address.start}:${address.end}`))
    throw new Error("Mortgage evidence identity does not match this forecast.");
  const first = points[0]!, last = points.at(-1)!;
  const firstIndex = basis.periods.findIndex(period => period.period.start === first.periodStart);
  if (firstIndex < 0 || artifact.version !== "household-replay/v3" && artifact.version !== "household-replay/v4" && firstIndex + points.length > 12)
    throw new Error("Bounded mortgage evidence is unavailable for this older forecast. Update the forecast.");
  const loan = basis.replay.kernel.executable.liabilityInput?.loans.find(value => String(value.principalLiabilityId) === liabilityId);
  if (!loan || loan.debtFamily !== undefined && loan.debtFamily !== "mortgage") throw new Error("Amortization is unavailable for this debt source.");
  const currency = Currency.of(basis.runMetadata.baseCurrency);
  if (points.some(point => point.cash.currency !== currency.code)) throw new Error("Mortgage periods use incompatible currencies.");
  const replay = evidenceWindow(basis, first.periodStart, last.periodEnd, observation);
  if (replay.periods.length !== points.length) throw new Error("Mortgage replay did not cover the selected window.");
  let previous = firstIndex === 0 ? basis.replay.kernel.executable.reconciledOpeningState.liabilities[loan.principalLiabilityId]?.balance
    : basis.periods.slice(0, firstIndex).flatMap(period => period.debtBalances?.filter(value => value.loanId === loan.id) ?? []).at(-1)?.endingPrincipal;
  const rows = replay.periods.map((period, index): MortgageMonth => {
    const zero = () => Money.zero(currency);
    const occurrences = period.liability?.liabilities.filter(value => value.loanId === loan.id) ?? [];
    const principalMovement = period.transactions.some(tx => tx.legs.some(leg => leg.type === "liability" && leg.entityId === loan.principalLiabilityId));
    // Occurrences can start after an extra-principal operation in this month.
    // The period boundary, rather than the first scheduled occurrence, is the
    // opening authority. The verified summary supplies the closing boundary.
    const opening = previous;
    const ending = basis.periods[firstIndex + index]?.debtBalances?.filter(value => value.loanId === loan.id).at(-1)?.endingPrincipal
      ?? (!principalMovement ? previous : index === replay.periods.length - 1 ? replay.closingLiabilities[loan.principalLiabilityId]?.balance : undefined);
    if (!opening || !ending) throw new Error("This loan has incomplete principal coverage in the selected window.");
    let interest = zero(), scheduled = zero(), extra = zero();
    const sourceIds: string[] = [], accounts = new Set<string>(), seen = new Set<string>();
    for (const tx of period.transactions) {
      const category = tx.type === "mortgage_interest_settlement" ? "interest" : tx.type === "mortgage_principal_payment" ? "scheduled" : tx.type === "mortgage_extra_principal" ? "extra" : undefined;
      if (!category || !tx.legs.some(leg => leg.type === "liability" && leg.entityId === (category === "interest" ? loan.interestPayableLiabilityId : loan.principalLiabilityId))) continue;
      if (seen.has(tx.id)) throw new Error("Mortgage evidence contains duplicate postings.");
      seen.add(tx.id);
      const target = category === "interest" ? loan.interestPayableLiabilityId : loan.principalLiabilityId;
      const liability = tx.legs.filter(leg => leg.type === "liability" && leg.entityId === target && leg.posting === "debit");
      const cash = tx.legs.filter(leg => leg.type === "cash" && leg.posting === "credit");
      const paid = liability.reduce((sum, leg) => sum.plus(leg.amount), zero());
      const funded = cash.reduce((sum, leg) => sum.plus(leg.amount), zero());
      if (!paid.equals(funded) || paid.isNegative() || liability.length + cash.length !== tx.legs.length)
        throw new Error("Mortgage settlement legs cannot be reconciled to funded cash.");
      if (category === "interest") interest = interest.plus(paid);
      else if (category === "scheduled") scheduled = scheduled.plus(paid);
      else extra = extra.plus(paid);
      tx.legs.forEach((leg, legIndex) => { sourceIds.push(`${tx.id}:leg:${legIndex}`); if (leg.type === "cash") accounts.add(String(leg.accountId)); });
    }
    const point = points[index]!;
    const sourceBalance = point.debtBalances.filter(value => value.loanId === loan.id).at(-1)?.principal;
    const principalReconciled = opening.minus(scheduled).minus(extra).equals(ending) &&
      (sourceBalance ? sourceBalance.currency === currency.code && Money.parse(sourceBalance.amount, currency).equals(ending) : occurrences.length === 0 && !principalMovement);
    const scheduledSource = occurrences.reduce((sum, value) => sum.plus(value.scheduledPrincipalPaid), zero());
    const extraSource = occurrences.reduce((sum, value) => sum.plus(value.extraPrincipalPaid), zero());
    const reconciled = principalReconciled && scheduled.equals(scheduledSource) && extra.equals(extraSource);
    previous = ending;
    return { start: point.periodStart, end: point.periodEnd, currency: currency.code,
      openingPrincipal: opening.amount.toString(), endingPrincipal: ending.amount.toString(), interestPaid: interest.amount.toString(),
      scheduledPrincipalPaid: scheduled.amount.toString(), extraPrincipalPaid: extra.amount.toString(),
      scheduledDue: occurrences.reduce((sum, value) => sum.plus(value.scheduledPayment), zero()).amount.toString(),
      interestAccrued: occurrences.reduce((sum, value) => sum.plus(value.currentInterest), zero()).amount.toString(),
      funding: occurrences.length ? [...new Set(occurrences.map(value => value.scheduledFundingStatus))].join(", ") : ending.isZero() ? "No payment scheduled · paid off" : "No payment scheduled",
      extraFunding: extra.isPositive() ? "Paid · posted cash verified" : [...new Set(occurrences.flatMap(value => value.extraFundingStatus ? [value.extraFundingStatus] : []))].join(", ") || "No extra cash paid",
      sourceIds, accountIds: [...accounts].sort(), reconciled };
  });
  if (admitted === undefined && artifact.version === "household-replay/v4") observeHouseholdForecastSources(basis);
  return { fingerprint, loanId: String(loan.id), liabilityId, start: first.periodStart, end: last.periodEnd,
    forecastStart: basis.replay.runContext.simulationStart, rows,
    status: rows.every(row => row.reconciled) ? "current" : "incomplete" };
}

/** Exact totals stop at the selected month and never bridge a gap or new loan. */
export function mortgageWindowTotals(mortgageWindow: MortgageWindow, selectedStart: string) {
  const index = mortgageWindow.rows.findIndex(row => row.start === selectedStart);
  if (index < 0) return undefined;
  const rows = mortgageWindow.rows.slice(0, index + 1), currency = Currency.of(rows[0]!.currency);
  if (rows.some((row, i) => !row.reconciled || row.currency !== currency.code || i > 0 &&
    (rows[i - 1]!.end !== row.start || rows[i - 1]!.endingPrincipal !== row.openingPrincipal))) return undefined;
  return { interest: rows.reduce((sum, row) => sum.plus(Money.parse(row.interestPaid, currency)), Money.zero(currency)).amount.toString(),
    principal: rows.reduce((sum, row) => sum.plus(Money.parse(row.scheduledPrincipalPaid, currency)).plus(Money.parse(row.extraPrincipalPaid, currency)), Money.zero(currency)).amount.toString(),
    start: mortgageWindow.start, end: rows.at(-1)!.end, fromForecastStart: mortgageWindow.start === mortgageWindow.forecastStart };
}

/** Disposable chart coordinates only. Exact strings remain the financial readout. */
export function mortgageBarCoordinates(rows: readonly MortgageMonth[]) {
  const totals = rows.map(row => decimal(row.interestPaid).plus(decimal(row.scheduledPrincipalPaid)).plus(decimal(row.extraPrincipalPaid)));
  const scale = totals.reduce((max, value) => value.compare(max) > 0 ? value : max, decimal("0"));
  return rows.map(row => [row.interestPaid, row.scheduledPrincipalPaid, row.extraPrincipalPaid].map(value =>
    scale.isPositive() ? Number(decimal(value).dividedBy(scale, new RoundingPolicy(8, "half_even")).times(decimal("100")).toString()) : 0));
}

/** Instance belongs to one current result/model. UI drops it on pending or stale. */
export class MortgageWindowCache {
  readonly #windows = new Map<string, MortgageWindow>();
  constructor(readonly forecast: PersonalHouseholdForecastReadModel, readonly model?: PortableModelEnvelope) {}
  get(liabilityId: string, startIndex: number): MortgageWindow {
    if (!Number.isSafeInteger(startIndex) || startIndex < 0) throw new Error("Select a supported mortgage window.");
    if (this.forecast.status === "unavailable") throw new Error(this.forecast.message);
    const points = this.forecast.points.slice(startIndex, startIndex + 12);
    const proof = householdEvidenceProof(points);
    const key = `${liabilityId}:${points[0]?.periodStart}:${points.at(-1)?.periodEnd}`;
    const cached = this.#windows.get(key);
    if (cached) {
      if (proof) restoreHouseholdForecastEvidence(proof, this.model);
      return cached;
    }
    const result = inspectMortgageWindow(points, liabilityId, undefined, this.model);
    if (this.#windows.size >= 4) this.#windows.delete(this.#windows.keys().next().value!);
    this.#windows.set(key, result);
    return result;
  }
}
