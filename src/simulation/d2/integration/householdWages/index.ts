import type { AccountingTransaction } from "../../../../accounting/index.js";
import { failValidation, issueCodes } from "../../../../diagnostics/index.js";
import { registerHouseholdEconomicOriginalAuthority, type AuthoritativeState, type HouseholdBankEventContext, type HouseholdDomainPostingEvidence,
  type HouseholdEconomicOriginalReference } from "../../../../state/index.js";
import { instant, utcMonthlyOccurrences, utcMonthlyPeriods, type Instant, type Period } from "../../../../time/index.js";
import type { Money } from "../../../../values/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { domainId, generatedOccurrenceKey } from "../../../../identity/index.js";
import { qualifyHouseholdBankRoute } from "../householdBank/index.js";
import type { RecurringIncomeStream, VerticalSlice2Input } from "../../../verticalSlice2.js";
import { qualifyModeledPayroll } from "./modeledPayroll.js";
import { qualifyHouseholdPayrollHealth, type HouseholdPayrollHealthSource } from "../../health/premiums/payrollBinding/index.js";
import { qualifyFsaRestrictedEvent } from "../../../../state/index.js";
import type { FsaEventReference } from "../healthShared/contracts.js";
import "../healthShared/originals.js";
export type WageStreamOriginal = Omit<RecurringIncomeStream, "householdWageSource">;
export const wageStreamOriginal = ({ householdWageSource: _source, ...stream }: RecurringIncomeStream): WageStreamOriginal => stream;

export interface HouseholdWageOccurrenceSourceRef {
  readonly version: "household-wage-source/v1";
  readonly bank: { readonly publisherId: string; readonly sourceId: string };
  readonly original: HouseholdEconomicOriginalReference;
  readonly health?: HouseholdPayrollHealthSource;
  readonly fsa?: FsaEventReference;
  /** Compiler-selected original journal kind, including payroll with no deductions. */
  readonly journalKind?: "income" | "payroll_income";
}
export type HouseholdWageSourceRef = HouseholdWageOccurrenceSourceRef | {
  readonly version: "household-wage-source/v2";
  /** The first actual original retains stream-level exclusivity identity.
   * Every installment still resolves and qualifies its own signed original. */
  readonly original: HouseholdEconomicOriginalReference;
  readonly bank: HouseholdWageOccurrenceSourceRef["bank"];
  readonly health?: never;
  readonly fsa?: never;
  readonly firstAt: Instant;
  readonly installments: Readonly<Record<string, HouseholdWageOccurrenceSourceRef>>;
};
/** Reconstructed by the independent employer archive, including the complete
 * signed journal. No caller amount or transaction is sent to the publisher. */
export interface HouseholdWageOriginal {
  readonly health?: HouseholdPayrollHealthSource;
  readonly fsa?: FsaEventReference;
  readonly employmentId?: string;
  readonly stream: WageStreamOriginal;
  readonly sourceId: string; readonly revisionId: string;
  readonly publishedAt: Instant; readonly knownAt: Instant;
  readonly effectiveFrom: Instant; readonly effectiveUntil: Instant;
  readonly status: "active" | "withdrawn";
  readonly employerId: string; readonly householdId: string; readonly personId: string;
  readonly incomeId: string; readonly occurrenceId: string;
  readonly period: Period; readonly gross: Money;
  readonly bankAccountId: string; readonly transaction: AccountingTransaction;
}
export interface HouseholdWageOriginalProvider {
  readonly publisherId: string;
  readonly readOriginals: (query: { readonly sourceId: string; readonly context: HouseholdBankEventContext }) => {
    readonly version: "household-wage-inventory/v1";
    readonly publisherId: string; readonly sourceId: string;
    readonly context: HouseholdBankEventContext;
    readonly checkedAt: Instant; readonly completeThrough: Instant; readonly completeness: "complete";
    readonly originals: readonly HouseholdWageOriginal[];
  } | undefined;
}
const providers = new Map<string, HouseholdWageOriginalProvider>();
const same = (a: unknown, b: unknown) => a === undefined || b === undefined
  ? a === b : canonicalSerialize(a) === canonicalSerialize(b);
const invalid = (): never => failValidation({ severity: "error", code: issueCodes.verticalSlice2InputInvalid,
  entityType: "vertical_slice_2", fieldPath: "incomes.householdWageSource", message: "HOUSEHOLD_WAGE_ORIGINAL_NOT_ADMITTED" });
function need(ok: boolean): asserts ok { if (!ok) invalid(); }
export function selectHouseholdWageOccurrence(source: HouseholdWageSourceRef, at: Instant): HouseholdWageOccurrenceSourceRef {
  if (source.version === "household-wage-source/v1") return source;
  const first = source.installments[source.firstAt], selected = source.installments[at];
  need(source.version === "household-wage-source/v2" && first !== undefined && selected !== undefined &&
    first.version === "household-wage-source/v1" && selected.version === "household-wage-source/v1" &&
    source.firstAt <= at && same(first.original, source.original) && same(first.bank, source.bank));
  return selected;
}

/** The exact signed transition inventory must explain all selected pay dates. */
export function assertQualifiedEmploymentEvents(stream: RecurringIncomeStream, householdId: string, context: RunContext,
  events: readonly import("../../../verticalSlice2.js").ScheduledCashFlowEvent[]): void {
  const source = stream.householdWageSource;
  const transitions = stream.employmentEvents ?? [];
  need(source !== undefined && stream.modeledPayroll === undefined && same(transitions, events));
  need(source.version === "household-wage-source/v2");
  const eventAt = source.firstAt;
  need(eventAt >= context.simulationStart && eventAt < context.simulationEnd && eventAt >= stream.start &&
    (stream.end === undefined || eventAt < stream.end));
  qualifySelectedHouseholdWage(selectHouseholdWageOccurrence(source, eventAt), wageStreamOriginal(stream), {
    runId: context.runId, asOf: context.asOf, dataCutoff: context.dataCutoff, householdId: domainId("household", householdId),
    personId: domainId("person", stream.ownerId), bankAccountId: stream.depositAccountId, direction: "credit",
    eventAt, eventId: `tx:recognition:income:${stream.id}:${eventAt}`,
  });
}

/** Validate issued income and event economics before period preparation. */
export function assertIncomeSources(input: VerticalSlice2Input, state: AuthoritativeState, context: RunContext): void {
  for (const stream of input.incomes) {
    if (stream.modeledPayroll === undefined && stream.activationEventId === undefined &&
        stream.terminationEventId === undefined && stream.employmentEvents === undefined &&
        !input.events.some(event => event.targetId === stream.id)) continue;
    const events = input.events.filter(event => event.targetId === stream.id);
    if (stream.householdWageSource !== undefined) {
      assertQualifiedEmploymentEvents(stream, input.householdId, context, events);
      continue;
    }
    if (stream.modeledPayroll === undefined && stream.activationEventId === undefined &&
        !events.some(event => event.kind === "activation")) continue;
    const activation = events.find(event => event.kind === "activation");
    const source = qualifyModeledPayroll(stream, input.householdId, state.accounts[stream.depositAccountId], context);
    if (!same(source.events ?? [], events) ||
        activation !== undefined && (source.nonSalaryType !== undefined || stream.activationEventId !== activation.id))
      failValidation({ severity: "error", code: issueCodes.verticalSlice2InputInvalid,
        entityType: "vertical_slice_2", message: "MODELED_PAYROLL_NOT_ADMITTED" });
  }
}
function sourceRead<T>(fn: () => T): T { try { return fn(); } catch { return invalid(); } }
/** Stable publication commitment. Distinct installment journals are freshly
 * reconstructed by the registered archive, never copied into every period. */
export const householdWageOriginalDigest = ({ transaction: _tx, gross: _gross, occurrenceId: _occurrence,
  period: _period, ...publication }: HouseholdWageOriginal): string => `sha256:${sha256(canonicalSerialize(publication))}`;
function read(ref: HouseholdEconomicOriginalReference, context: HouseholdBankEventContext) {
  instant(context.asOf); instant(context.dataCutoff); instant(context.eventAt);
  need(ref.version === "household-economic-original/v1" && ref.family === "wage" && context.direction === "credit" && context.dataCutoff <= context.asOf);
  const provider = providers.get(ref.publisherId);
  need(provider !== undefined);
  const h = immutableConfiguration(sourceRead(() => provider.readOriginals(immutableConfiguration({ sourceId: ref.sourceId, context }))));
  need(h !== undefined && h.version === "household-wage-inventory/v1" && h.publisherId === ref.publisherId && h.sourceId === ref.sourceId &&
    same(h.context, context) && h.completeness === "complete" && h.checkedAt === context.asOf && h.completeThrough === context.dataCutoff &&
    h.originals.length > 0 && h.originals.length <= 1200 && new Set(h.originals.map(o => o.revisionId)).size === h.originals.length);
  for (const o of h.originals) {
    instant(o.publishedAt); instant(o.knownAt); instant(o.effectiveFrom); instant(o.effectiveUntil);
    need(o.sourceId === ref.sourceId && o.revisionId.trim().length > 0 && o.publishedAt <= o.knownAt && o.effectiveFrom < o.effectiveUntil);
  }
  const eligible = h.originals.filter(o => o.publishedAt <= context.asOf && o.knownAt <= context.dataCutoff && o.effectiveFrom <= context.eventAt)
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  const publication = eligible[0];
  need(publication !== undefined && publication.status === "active" && publication.revisionId === ref.revisionId &&
    (eligible[1] === undefined || eligible[1].publishedAt !== publication.publishedAt) && publication.effectiveUntil > context.eventAt &&
    householdWageOriginalDigest(publication) === ref.digest);
  const original = publication;
  const events = original.stream.employmentEvents ?? [];
  if (events.length || original.stream.activationEventId !== undefined || original.stream.terminationEventId !== undefined) {
    need(original.employmentId !== undefined && original.employmentId.trim().length > 0 &&
      events.length === Number(original.stream.activationEventId !== undefined) + Number(original.stream.terminationEventId !== undefined) &&
      new Set(events.map(event => event.id)).size === events.length && events.every(event => event.targetId === original.incomeId &&
        (event.kind === "activation" ? event.id === original.stream.activationEventId && context.eventAt >= instant(event.effectiveAt)
          : event.kind === "termination" && event.id === original.stream.terminationEventId && context.eventAt < instant(event.effectiveAt))));
  }
  if (original.fsa !== undefined) {
    const payroll = qualifyFsaRestrictedEvent(original.fsa, context, context).payroll;
    need(payroll !== undefined && payroll.employmentId === original.employmentId && payroll.employerId === original.employerId &&
      payroll.incomeId === original.incomeId && payroll.occurrenceId === original.occurrenceId && same(payroll.final, original.transaction));
  }
  if (original.health !== undefined)
    need(original.health.version === "household-payroll-health-source/v1" && original.transaction.type === "payroll_income");
  need(original.stream.id === original.incomeId && original.stream.ownerId === original.personId && original.stream.depositAccountId === original.bankAccountId &&
    original.householdId === context.householdId && original.personId === context.personId &&
    original.bankAccountId === context.bankAccountId && original.employerId.trim().length > 0 && original.personId !== original.householdId &&
    original.period.start <= context.eventAt && context.eventAt < original.period.end &&
    original.transaction.id === `tx:recognition:income:${original.incomeId}:${context.eventAt}` && original.transaction.id === context.eventId &&
    original.transaction.date === context.eventAt && ["income", "payroll_income"].includes(original.transaction.type) &&
    original.gross.isPositive() && original.gross.amount.fitsScale(2));
  const credits = original.transaction.legs.filter(l => l.type === "income"), cash = original.transaction.legs.filter(l => l.type === "cash");
  need(credits.length === 1 && credits[0]!.posting === "credit" && credits[0]!.amount.equals(original.gross) && cash.length <= 1 &&
    cash.every(l => l.posting === "debit" && l.accountId === context.bankAccountId && l.cashFlowClass === "operating") &&
    original.transaction.legs.every(l => !l.amount.isNegative() && l.amount.amount.fitsScale(2) && l.amount.currency.equals(original.gross.currency)));
  if (original.transaction.type === "income") need(original.transaction.legs.length === 2 && cash.length === 1 && cash[0]!.amount.equals(original.gross));
  return { original, witness: { original: ref, source: { kind: "organization" as const, id: original.employerId },
    payer: { kind: "organization" as const, id: original.employerId }, beneficiary: context.personId } };
}
export function registerHouseholdWageOriginalProvider(provider: HouseholdWageOriginalProvider): void {
  need(provider.publisherId.trim().length > 0 && !providers.has(provider.publisherId));
  const registered = Object.freeze({ publisherId: provider.publisherId, readOriginals: provider.readOriginals.bind(provider) });
  registerHouseholdEconomicOriginalAuthority("wage", provider.publisherId, { qualify: (ref, context) => {
    try { const { original, witness } = read(ref, context);
      return { witness, transaction: original.transaction, context,
        ...(original.fsa === undefined ? {} : { fsa: original.fsa }),
        requiredFamilies: original.health === undefined ? ["wage"] : ["wage", "payroll_health"],
        ...(original.health === undefined ? {} : { payrollHealthPublisher: {
          publisherId: original.health.publisherId, sourceId: original.health.sourceId,
        } }) };
    } catch { return undefined; }
  } });
  providers.set(provider.publisherId, registered);
}
export function qualifyHouseholdWage(source: HouseholdWageSourceRef, context: HouseholdBankEventContext,
  expected: { readonly stream: WageStreamOriginal; readonly incomeId: string; readonly occurrenceId: string; readonly period: Period; readonly gross: Money; readonly transaction: AccountingTransaction },
): HouseholdDomainPostingEvidence {
  source = selectHouseholdWageOccurrence(source, context.eventAt);
  return qualifyObservedWage(source, context, expected, read(source.original, context));
}

/** Retrieve the exact standalone signed paycheck for a separately qualified
 * plan election. Benefit composites still use the existing paycheck writer. */
export function observeWorkplacePaycheck(source: HouseholdWageOccurrenceSourceRef, context: HouseholdBankEventContext,
  selection: { readonly incomeId: string; readonly scenarioId: RunContext["scenarioId"] }) {
  const observed = read(source.original, context), { original } = observed;
  const { stream, gross, transaction } = original;
  const { incomeId } = selection;
  const period = utcMonthlyPeriods(instant(`${context.eventAt.slice(0, 7)}-01T00:00:00.000Z`), 1)[0]!;
  const occurrenceId = generatedOccurrenceKey({ scenarioId: selection.scenarioId, primitiveInstanceId: stream.primitiveIds.recurrence,
    scheduledAt: context.eventAt, semanticEffectType: "income-recognition", economicTargetId: domainId("income", incomeId) });
  need(original.health === undefined && original.fsa === undefined && transaction.type === "payroll_income" &&
    context.eventAt >= stream.start && (stream.end === undefined || context.eventAt < stream.end) &&
    utcMonthlyOccurrences(stream.recurrence.anchor, period, stream.recurrence.invalidDayPolicy).includes(context.eventAt) &&
    source.bank.publisherId !== source.original.publisherId);
  return { original, evidence: qualifyObservedWage(source, context, { stream, incomeId, occurrenceId, period, gross, transaction }, observed) };
}
function qualifyObservedWage(source: HouseholdWageOccurrenceSourceRef, context: HouseholdBankEventContext,
  expected: { readonly stream: WageStreamOriginal; readonly incomeId: string; readonly occurrenceId: string; readonly period: Period; readonly gross: Money; readonly transaction: AccountingTransaction },
  { original, witness }: ReturnType<typeof read>): HouseholdDomainPostingEvidence {
  need(same(original.health, source.health) && same(original.fsa, source.fsa) &&
    (source.journalKind === undefined || source.journalKind === original.transaction.type) &&
    same({ stream: original.stream, incomeId: original.incomeId, occurrenceId: original.occurrenceId, period: original.period, gross: original.gross, transaction: original.transaction }, expected));
  const route = qualifyHouseholdBankRoute(source.bank.publisherId, source.bank.sourceId, context);
  const health = source.health === undefined ? undefined : qualifyHouseholdPayrollHealth(source.health, context,
    source.fsa === undefined ? undefined : "fsa_payroll");
  const fsa = source.fsa === undefined ? undefined : qualifyFsaRestrictedEvent(source.fsa, context, context).payroll;
  if (source.fsa !== undefined) need(fsa !== undefined && fsa.employerId === original.employerId &&
    fsa.incomeId === expected.incomeId && fsa.occurrenceId === expected.occurrenceId &&
    same(fsa.final, expected.transaction));
  if (health !== undefined) {
    const binding = health.payrollHealth.deduction.source;
    need(health.bankOwnerId === (route.personOwnerId ?? context.householdId) && binding.employerId === original.employerId &&
      (original.employmentId === undefined || health.employmentId === original.employmentId) &&
      binding.incomeId === expected.incomeId && binding.occurrenceId === expected.occurrenceId &&
      binding.periodStart === expected.period.start && binding.periodEnd === expected.period.end &&
      same(health.transaction, fsa?.original ?? expected.transaction));
  }
  return immutableConfiguration({ ...(source.fsa === undefined ? { version: "household-domain-posting/v1" as const }
    : { version: "household-domain-posting/v3" as const, fsa: source.fsa }), context,
    route, originals: health === undefined ? [witness] : [witness, health.witness] });
}

/** Bind the selected compiler stream to the original installment before the
 * actual optimized/reference payroll writer independently reconstructs it. */
export function qualifySelectedHouseholdWage(source: HouseholdWageOccurrenceSourceRef, stream: WageStreamOriginal,
  context: HouseholdBankEventContext): { readonly evidence: HouseholdDomainPostingEvidence; readonly journalKind: "income" | "payroll_income" } {
  const { original } = read(source.original, context);
  need(original.employmentId !== undefined && original.employmentId.trim().length > 0);
  need(original.transaction.type === "income" || original.transaction.type === "payroll_income");
  return { journalKind: original.transaction.type, evidence: qualifyHouseholdWage(source, context, { stream,
    incomeId: original.incomeId, occurrenceId: original.occurrenceId, period: original.period, gross: original.gross, transaction: original.transaction }) };
}

/** Capture the independently signed occurrence, including the journal fields
 * excluded from the recurring employer publication digest. */
export function observeSelectedWageOriginal(source: HouseholdWageOccurrenceSourceRef, context: HouseholdBankEventContext): string {
  const observed = read(source.original, context);
  const { original } = observed;
  need(original.employmentId !== undefined && original.employmentId.trim().length > 0);
  need(original.transaction.type === "income" || original.transaction.type === "payroll_income");
  // Qualify the very occurrence whose signed digest is retained. BANK,
  // premium and FSA sources still perform their independent reads here.
  // The caller repeats this complete observation at each outward boundary.
  const evidence = qualifyObservedWage(source, context, { stream: original.stream, incomeId: original.incomeId,
    occurrenceId: original.occurrenceId, period: original.period, gross: original.gross, transaction: original.transaction }, observed);
  return sha256(canonicalSerialize({ original, evidence }));
}

/** Exclusivity admission uses employer publications, never stream labels or
 * trace references. Actual wage execution still checks its entire journal. */
export function qualifyDistinctWage(source: HouseholdWageSourceRef, stream: WageStreamOriginal, context: HouseholdBankEventContext): void {
  if (source.version === "household-wage-source/v2") {
    const month = utcMonthlyPeriods(instant(`${context.eventAt.slice(0, 7)}-01T00:00:00.000Z`), 1)[0]!;
    const dues = utcMonthlyOccurrences(stream.recurrence.anchor, month, stream.recurrence.invalidDayPolicy)
      .filter(at => at >= stream.start && (stream.end === undefined || at < stream.end) &&
        (stream.employmentEvents ?? []).every(event => event.kind === "activation" ? at >= event.effectiveAt : at < event.effectiveAt));
    if (dues.length === 0 && stream.employmentEvents?.length) {
      const at = source.firstAt;
      qualifySelectedHouseholdWage(selectHouseholdWageOccurrence(source, at), stream,
        { ...context, eventAt: at, eventId: `tx:recognition:income:${stream.id}:${at}` });
      return;
    }
    need(dues.length === 1);
    const at = dues[0]!;
    qualifyDistinctWage(selectHouseholdWageOccurrence(source, at), stream,
      { ...context, eventAt: at, eventId: `tx:recognition:income:${stream.id}:${at}` });
    return;
  }
  need(source.version === "household-wage-source/v1" && source.original.family === "wage");
  const provider = providers.get(source.original.publisherId);
  need(provider !== undefined);
  const h = immutableConfiguration(sourceRead(() => provider.readOriginals({ sourceId: source.original.sourceId, context })));
  need(h !== undefined && h.publisherId === source.original.publisherId && h.sourceId === source.original.sourceId && same(h.context, context) &&
    h.checkedAt === context.asOf && h.completeThrough === context.dataCutoff && h.completeness === "complete");
  const known = h.originals.filter(o => o.knownAt <= context.dataCutoff && o.publishedAt <= context.asOf &&
    o.effectiveFrom <= context.eventAt).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  const doc = known[0];
  need(doc !== undefined && doc.status === "active" && doc.incomeId === stream.id && same(doc.stream, stream) && doc.personId === context.personId &&
    doc.householdId === context.householdId && doc.bankAccountId === context.bankAccountId);
  need(doc.period.start <= context.eventAt && context.eventAt < doc.period.end);
  const actual = { ...context, eventAt: doc.transaction.date, eventId: doc.transaction.id };
  const admitted = read(source.original, actual);
  need(admitted.original.incomeId === stream.id && same(admitted.original.stream, stream) &&
    same(admitted.original.health, source.health) && same(admitted.original.fsa, source.fsa));
  if (source.health !== undefined || source.fsa !== undefined) qualifyHouseholdWage(source, actual, {
    stream, incomeId: admitted.original.incomeId, occurrenceId: admitted.original.occurrenceId,
    period: admitted.original.period, gross: admitted.original.gross, transaction: admitted.original.transaction,
  });
  qualifyHouseholdBankRoute(source.bank.publisherId, source.bank.sourceId, actual);
}
