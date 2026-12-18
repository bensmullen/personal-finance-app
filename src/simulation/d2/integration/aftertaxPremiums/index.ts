import { accountingTransactionId } from "../../../../accounting/index.js";
import { registerHouseholdCallbackOwner } from "../../../../state/index.js";
import { domainId, type GeneratedOccurrenceKey } from "../../../../identity/index.js";
import { ValidationError } from "../../../../diagnostics/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { householdPayrollHealthPostingEvidence, qualifyPayrollHealthSource, requalifyPayrollHealthPosting, visitOverlappingPayrollHealthPostings,
  unfundedHealthPremiumEvidence,
  type AuthoritativeState, type HouseholdBankEventContext,
  type HouseholdEconomicOriginalReference, type PayrollHealthSourceBinding } from "../../../../state/index.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../funding/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../lineage/index.js";
import { civilDate, instant, type CivilDate, type Instant, type Period } from "../../../../time/index.js";
import { Currency, Money, Rate, rateConvention } from "../../../../values/index.js";
import { applyHouseholdExecutionOverlay, type CompiledHouseholdKernel } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import type { HouseholdOperationFacts } from "../../../r3/domainOperations.js";
import type { PreparedOperationParticipant } from "../../../r3/operations.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { qualifyHouseholdExpense, registerHouseholdExpenseOriginalProvider,
  type HouseholdExpenseOriginal, type HouseholdExpenseSourceRef } from "../householdBank/expenses.js";
import type { RecurringExpenseStream } from "../../../verticalSlice2.js";
import { proposePremiums, type PremiumDiagnostic, type PremiumProposal, type PremiumRequest, type PremiumSource } from "../../health/premiums/index.js";

/** Confirmation binds an exact C1 occurrence to explicit engine identities. No account discovery. */
export interface ConfirmedPremium {
  readonly householdExpenseSource?: HouseholdExpenseSourceRef;
  readonly proposal: PremiumProposal;
  readonly expenseId: RecurringExpenseStream["id"];
  readonly primitiveIds: RecurringExpenseStream["primitiveIds"];
  readonly settlementPriority: number;
  readonly bank: {
    readonly accountId: RecurringExpenseStream["paymentAccountId"];
    readonly householdId: string;
    readonly payerId: string;
    readonly classification: "BANK";
    readonly evidence: PremiumSource;
  };
  readonly payable: {
    readonly liabilityId: RecurringExpenseStream["payableLiabilityId"];
    readonly householdId: string;
    readonly payerId: string;
    readonly coverageId: string;
    readonly evidence: PremiumSource;
  };
}

/** Source declarations cover every overlapping generic stream; opaque booleans are insufficient. */
export interface PremiumRepresentation {
  readonly operationId: string;
  readonly streamId: string;
  readonly relationship: "equivalent_expense" | "distinct_obligation";
  readonly quoteId: string;
  readonly evidence: PremiumSource;
  readonly streamSourceTraceId: string;
}
export interface AftertaxPremiumInput {
  /** Required for source-qualified Household BANK admission. */
  readonly runContext?: RunContext;
  readonly recognitionProof?: "household-domain-posting/v4";
  readonly kernel: CompiledHouseholdKernel;
  readonly request: PremiumRequest;
  readonly asOf: CivilDate;
  readonly confirmed: readonly ConfirmedPremium[];
  readonly representations: readonly PremiumRepresentation[];
}

const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const nonempty = (value: string) => typeof value === "string" && value.trim().length > 0;
const same = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
const identityStrings = (value: unknown, seen = new Set<object>(), found = new Set<string>()): Set<string> => {
  if (typeof value === "string") found.add(value);
  else if (value !== null && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const item of Object.values(value)) identityStrings(item, seen, found);
  }
  return found;
};
const monthEnd = (date: CivilDate): CivilDate => {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  return civilDate(`${month === 12 ? year + 1 : year}-${String(month === 12 ? 1 : month + 1).padStart(2, "0")}-01`);
};
const qualified = (source: PremiumSource, asOf: CivilDate, start: CivilDate, end: CivilDate) => {
  civilDate(source.start); civilDate(source.endExclusive); civilDate(source.asOf);
  return [source.ruleSnapshotId, source.sourcePublication, source.ruleFamily, source.jurisdiction, source.version].every(nonempty)
    && source.projectionStatus === "verified" && source.asOf <= asOf
    && source.start <= start && source.endExclusive >= end;
};

/** Independently controlled coverage/plan archive. Neither portable streams nor
 * caller confirmations install a publisher or supply its originals. */
export interface AftertaxPremiumOriginal {
  readonly version: string;
  readonly publishedAt: RunContext["asOf"];
  readonly knownAt: RunContext["dataCutoff"];
  readonly request: PremiumRequest;
  readonly confirmation: Omit<ConfirmedPremium, "householdExpenseSource">;
  readonly original: HouseholdExpenseOriginal;
}
export interface AftertaxPremiumSourcePort {
  readonly publisherId: string;
  readonly readOriginal: (reference: HouseholdEconomicOriginalReference,
    context: HouseholdBankEventContext) => AftertaxPremiumOriginal | undefined;
}
const premiumPublishers = new Map<string, AftertaxPremiumSourcePort>();
export const aftertaxPremiumOriginalDigest = (d: Omit<AftertaxPremiumOriginal, "original">): string =>
  `sha256:${sha256(canonicalSerialize({ version: d.version, publishedAt: d.publishedAt, knownAt: d.knownAt,
    request: d.request, confirmation: d.confirmation }))}`;

function readPremiumOriginal(ref: HouseholdEconomicOriginalReference, context: HouseholdBankEventContext): AftertaxPremiumOriginal {
  const raw = premiumPublishers.get(ref.publisherId)?.readOriginal(Object.freeze({ ...ref }), Object.freeze({ ...context }));
  if (!raw) throw new Error("PREMIUM_ORIGINAL_UNAVAILABLE");
  const d = immutableConfiguration(raw), b = d.confirmation, p = b.proposal, o = d.original;
  const coverage = d.request.coverages.find(c => c.id === p.coverageId);
  const start = civilDate(`${p.effectiveAt.slice(0, 7)}-01`), end = monthEnd(p.effectiveAt);
  const regenerated = proposePremiums(d.request);
  if (ref.family !== "health_premium" || ref.revisionId !== d.version || ref.digest !== aftertaxPremiumOriginalDigest(d)
    || !same(o.witness.original, ref) || !same(o.context, context)
    || instant(d.publishedAt) > instant(d.knownAt) || d.knownAt > context.dataCutoff || d.publishedAt > context.asOf
    || d.knownAt > context.eventAt || context.dataCutoff > context.asOf
    || !coverage || coverage.planFamily !== "health_insurance" || coverage.medicare || coverage.route.kind !== "aftertax_bank"
    || !["monthly", "annual"].includes(coverage.quote.schedule.frequency)
    || [coverage.start, coverage.endExclusive, d.request.period.start, d.request.period.endExclusive].some(date => !date.endsWith("-01"))
    || regenerated.proposals.filter(q => q.operationId === p.operationId && same(q, p)).length !== 1
    || regenerated.diagnostics.some(q => q.affectedOutput === "quoted_premium")
    || !d.request.memberIds.includes(p.payerId) || !p.memberIds.includes(o.witness.beneficiary)
    || context.householdId !== p.householdId || context.personId !== p.payerId || context.bankAccountId !== b.bank.accountId
    || context.direction !== "debit" || context.eventAt !== at(p.effectiveAt)
    || b.bank.accountId !== coverage.route.sourceAccountId || b.bank.householdId !== p.householdId || b.bank.payerId !== p.payerId
    || b.bank.classification !== "BANK" || b.payable.householdId !== p.householdId || b.payable.payerId !== p.payerId
    || b.payable.coverageId !== p.coverageId || o.expenseId !== b.expenseId
    || o.period.start !== at(start) || o.period.end !== at(end)
    || o.witness.source.kind !== "organization" || o.witness.source.id !== p.recipientId
    || o.witness.payer.kind !== "person" || o.witness.payer.id !== p.payerId
    || ![p.source, coverage.route.evidence, ...coverage.eligibility.map(e => e.evidence),
      ...p.coordinationEvidence.map(e => e.evidence), b.bank.evidence, b.payable.evidence]
      .every(s => qualified(s, civilDate((context.dataCutoff < context.eventAt ? context.dataCutoff : context.eventAt).slice(0, 10)), start, end))
    || !p.memberAmount.isPositive() || ![o.recognition, o.settlement].every(tx => tx.legs.every(l => l.amount.equals(p.memberAmount)))
    || o.recognition.legs[1]?.type !== "liability" || o.recognition.legs[1].entityId !== b.payable.liabilityId)
    throw new Error("PREMIUM_ORIGINAL_NOT_QUALIFIED");
  return d;
}

/** Selected compiler runs resolve the event from its independently published
 * address before constructing any recurring cash stream. */
export function qualifySelectedAftertaxPremium(source: HouseholdExpenseSourceRef, context: HouseholdBankEventContext): AftertaxPremiumOriginal {
  try {
    const original = readPremiumOriginal(source.original, context);
    const { expenseId, occurrenceId, claimId, period, recognition, settlement } = original.original;
    qualifyHouseholdExpense(source, context, { expenseId, occurrenceId, claimId, period, recognition, settlement });
    return original;
  } catch (error) {
    return reject(error instanceof Error ? error.message : "PREMIUM_ORIGINAL_NOT_QUALIFIED");
  }
}

export function registerAftertaxPremiumSourcePort(port: AftertaxPremiumSourcePort): void {
  if (!nonempty(port.publisherId) || premiumPublishers.has(port.publisherId)) throw new Error("PREMIUM_PUBLISHER_DUPLICATE");
  premiumPublishers.set(port.publisherId, Object.freeze({ publisherId: port.publisherId, readOriginal: port.readOriginal.bind(port) }));
  registerHouseholdExpenseOriginalProvider({ family: "health_premium", publisherId: port.publisherId,
    readOriginal: (ref, context) => { try { return readPremiumOriginal(ref, context).original; } catch { return undefined; } } });
}

interface PremiumGuardBinding {
  readonly source: HouseholdExpenseSourceRef;
  readonly context: HouseholdBankEventContext;
  /** Older guard artifacts predate durable unpaid recognitions. */
  readonly recognitionProof?: "household-domain-posting/v4";
}
/** Observe the real payroll proof, regardless of which route executes first.
 * A conflict rolls back the period; this guard never posts money. */
type PremiumOriginalReader = () => AftertaxPremiumOriginal;
const ownedParticipants = new WeakMap<object, { readonly binding: PremiumGuardBinding; readonly original: PremiumOriginalReader }>();
export const ownsAftertaxPremiumGuard = (participant: object): boolean => ownedParticipants.has(participant);
registerHouseholdCallbackOwner("aftertax_premiums", ownsAftertaxPremiumGuard);
const reject = (message: string): never => {
  throw new ValidationError({ severity: "error", code: "AFTERTAX_PREMIUM_NOT_ADMITTED",
    entityType: "aftertax_premium", message });
};
const checkRunContext = (binding: PremiumGuardBinding, context: RunContext): void => {
  if (context.runId !== binding.context.runId || context.asOf !== binding.context.asOf || context.dataCutoff !== binding.context.dataCutoff)
    reject("PREMIUM_RUN_CONTEXT_CHANGED");
};
const inspectPremium = (d: AftertaxPremiumOriginal, s: PayrollHealthSourceBinding, members: readonly string[] = [s.ownerId]): void => {
  const p = d.confirmation.proposal;
  if (s.householdId === p.householdId && (s.planId === p.planId || s.coverageId === p.coverageId)
    && (s.ownerId === p.payerId || members.some(member => p.memberIds.includes(member)))
    && s.periodStart < d.original.period.end && s.periodEnd > d.original.period.start)
    reject("DUPLICATE_PREMIUM_PAYROLL_ROUTE");
};
type Observation = NonNullable<Parameters<NonNullable<HouseholdKernelParticipant["observe"]>>[3]>;
const payrollRows = (facts: HouseholdOperationFacts) => facts.cash?.payrollWithholding ?? facts.summary?.cash?.payrollWithholding ?? [];
const qualifyPostedRow = (row: ReturnType<typeof payrollRows>[number], observation: Observation) => {
  if (!nonempty(row.transactionId)) return reject("PAYROLL_POSTING_UNAVAILABLE");
  const transactionId = accountingTransactionId(row.transactionId);
  const proof = observation.postingProofs?.[transactionId];
  if (!proof || proof.transaction.id !== transactionId || proof.transaction.type !== "payroll_income"
    || proof.transaction.date !== row.at || proof.registration.role !== "original"
    || proof.registration.operationId !== transactionId) return reject("PAYROLL_POSTING_UNAVAILABLE");
  const composite = householdPayrollHealthPostingEvidence(proof, observation.context);
  const deduction = composite?.deduction ?? (proof.registration.kind === "payroll_health_deduction"
    ? requalifyPayrollHealthPosting(proof, observation.context) : undefined);
  if (!deduction || !same(deduction, row.healthDeduction) || deduction.source.transactionId !== transactionId
    || deduction.source.incomeId !== row.incomeId || deduction.source.ownerId !== row.ownerId
    || deduction.source.employerId !== row.employerId || deduction.source.occurrenceId !== row.occurrenceId
    || deduction.source.bankAccountId !== row.depositAccountId || deduction.source.householdId !== proof.registration.householdId
    || deduction.source.ownerId !== proof.registration.personId || deduction.source.bankAccountId !== proof.registration.bankAccountId)
    return reject("PAYROLL_HEALTH_ORIGINAL_UNAVAILABLE");
  return { source: deduction.source, members: composite?.memberIds };
};
function premiumGuard(input: PremiumGuardBinding): HouseholdKernelParticipant {
  if (input.recognitionProof !== undefined && input.recognitionProof !== "household-domain-posting/v4")
    return reject("PREMIUM_RECOGNITION_PROOF_VERSION_INVALID");
  const binding = immutableConfiguration(input), id = `aftertax-source:${canonicalSerialize(binding.source.original)}`;
  const original = () => {
    try { return readPremiumOriginal(binding.source.original, binding.context); }
    catch (error) { return reject(error instanceof Error ? error.message : "PREMIUM_ORIGINAL_UNAVAILABLE"); }
  };
  const inspect = (s: PayrollHealthSourceBinding, members?: readonly string[]) => inspectPremium(original(), s, members);
  const participant = Object.freeze({ id, version: "1", portableCodec: "d2-aftertax-source/v1", economicInputs: binding,
    prepare: (context, period, opening) => {
      if (binding.context.eventAt >= period.start && binding.context.eventAt < period.end) {
        checkRunContext(binding, context);
        original();
        for (const proof of Object.values(opening.state.d2PostedTransactions ?? {})) {
          if (proof.registration.kind === "payroll_health_deduction") {
            inspect(requalifyPayrollHealthPosting(proof, context).source);
            continue;
          }
          const composite = householdPayrollHealthPostingEvidence(proof, context);
          if (composite) inspect(composite.deduction.source, composite.memberIds);
        }
      }
      return { id, operations: [] };
    },
    observe: (_descriptor, facts, runtime, observation) => {
      for (const row of payrollRows(facts)) {
        if (!row.healthDeduction) continue;
        if (!observation) {
          // Legacy direct callers can still identify an overlap through the
          // signed publisher original. Composite evidence needs its posted proof.
          const legacy = qualifyPayrollHealthSource(row.healthDeduction.source, binding.context);
          if (legacy.status === "qualified" && legacy.transaction.id === row.healthDeduction.source.transactionId
            && same(legacy.deduction, row.healthDeduction)) inspect(legacy.deduction.source);
          return reject("PAYROLL_POSTING_UNAVAILABLE");
        }
        const { source, members } = qualifyPostedRow(row, observation);
        inspect(source, members);
      }
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.set(participant, { binding, original });
  return participant;
}
registerHouseholdParticipantCodec({ codec: "d2-aftertax-source/v1", restore: value => premiumGuard(value as PremiumGuardBinding),
  owns: ownsAftertaxPremiumGuard });

type CountWork = (counts: Readonly<Record<string, number>>) => void;
interface IndexedPremiumGuard {
  readonly id: string;
  readonly order: number;
  readonly binding: PremiumGuardBinding;
  readonly period: Period;
  readonly original: PremiumOriginalReader;
}
type PremiumGuardDispatch = readonly (HouseholdKernelParticipant | PremiumGuardGroup)[];
interface PremiumGuardGroup {
  readonly prepare: (context: RunContext, period: Period, state: AuthoritativeState) => readonly PreparedOperationParticipant<HouseholdOperationFacts>[];
  readonly observe: (rows: readonly ReturnType<typeof qualifyPostedRow>[]) => void;
}
export const qualifyPremiumGuardPayrollRows = (facts: HouseholdOperationFacts, observation: Observation, count: CountWork) =>
  payrollRows(facts).filter(row => row.healthDeduction).map(row => {
    count({ premiumPayrollRowsQualified: 1 });
    return qualifyPostedRow(row, observation);
  });

/** Internal dispatch only. Restore has the same factory ownership as attach,
 * but a restored date is eligible only when it binds the actual v1 stream. */
export function planPremiumGuardDispatch(participants: readonly HouseholdKernelParticipant[],
  expenses: readonly RecurringExpenseStream[], householdId: string | undefined, count: CountWork, useGroups: boolean): {
    readonly dispatch: PremiumGuardDispatch;
    readonly validateDueBinding: (participant: HouseholdKernelParticipant, period: Period) => void;
    readonly hasInvalidBinding: (participant: HouseholdKernelParticipant) => boolean;
    readonly verifyCommitted: (state: AuthoritativeState, period: Period, durableOnly?: boolean) => void;
  } {
  const streams = new Map<string, RecurringExpenseStream | undefined>();
  for (const expense of expenses) if (expense.householdExpenseSource?.original.family === "health_premium") {
    const key = canonicalSerialize(expense.householdExpenseSource.original);
    streams.set(key, streams.has(key) ? undefined : expense);
  }
  const mismatches = new Map<HouseholdKernelParticipant, Instant>();
  const dueMonths = new Map<string, IndexedPremiumGuard[]>();
  const indexGuard = (participant: HouseholdKernelParticipant, order: number): IndexedPremiumGuard | undefined => {
    const entry = ownedParticipants.get(participant);
    if (!entry) return undefined;
    const { binding } = entry, c = binding.context;
    const stream = streams.get(canonicalSerialize(binding.source.original));
    if (stream?.recurrence?.kind !== "utc_monthly") {
      if (!c || typeof c !== "object") return reject("PREMIUM_ORIGINAL_NOT_QUALIFIED");
      mismatches.set(participant, c.eventAt);
      return undefined;
    }
    const eventAt = stream.recurrence.anchor;
    if (!c || typeof c !== "object" || !same(stream.householdExpenseSource, binding.source) || c.direction !== "debit"
      || stream.recognitionProof !== binding.recognitionProof
      || c.householdId !== householdId
      || c.personId !== stream.ownerId || c.bankAccountId !== stream.paymentAccountId
      || c.eventId !== `settlement:obligation:recognition:expense:${stream.id}:${c.eventAt}`
      || c.eventAt !== eventAt) {
      mismatches.set(participant, eventAt);
      return undefined;
    }
    try {
      const date = civilDate(instant(c.eventAt).slice(0, 10));
      const period = { start: at(`${date.slice(0, 7)}-01`), end: at(monthEnd(date)) };
      if (c.eventAt !== at(date) || stream.start !== period.start || stream.end !== period.end) {
        mismatches.set(participant, eventAt);
        return undefined;
      }
      return { id: participant.id, order, ...entry, period };
    } catch {
      mismatches.set(participant, eventAt);
      return undefined;
    }
  };

  const group = (guards: readonly IndexedPremiumGuard[]): PremiumGuardGroup => {
    const byEvent = [...guards].sort((a, b) => String(a.binding.context.eventAt).localeCompare(b.binding.context.eventAt));
    // Both month bounds are monotone in event order. A binary search skips
    // every earlier month, including when a payroll interval spans many years.
    const select = (before: (guard: IndexedPremiumGuard) => boolean, through: (guard: IndexedPremiumGuard) => boolean) => {
      let low = 0, high = byEvent.length, visits = 0;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        visits++;
        if (before(byEvent[mid]!)) low = mid + 1;
        else high = mid;
      }
      const selected: IndexedPremiumGuard[] = [];
      for (let index = low; index < byEvent.length; index++) {
        const guard = byEvent[index]!;
        visits++;
        if (!through(guard)) break;
        selected.push(guard);
      }
      count({ premiumGuardDateIndexVisits: visits });
      return selected;
    };
    const read = (guard: IndexedPremiumGuard) => {
      const d = guard.original();
      if (d.original.period.start !== guard.period.start || d.original.period.end !== guard.period.end)
        return reject("PREMIUM_ORIGINAL_NOT_QUALIFIED");
      return d;
    };
    return {
      prepare(context, period, state) {
        count({ premiumGuardGroupPreparations: 1 });
        return select(guard => guard.binding.context.eventAt < period.start,
          guard => guard.binding.context.eventAt < period.end).sort((a, b) => a.order - b.order).map(guard => {
          count({ premiumGuardPreparations: 1 });
          checkRunContext(guard.binding, context);
          const d = read(guard);
          visitOverlappingPayrollHealthPostings(state, context,
            { ...d.confirmation.proposal, ...guard.period }, (source, members) => inspectPremium(d, source, members), count);
          return { id: guard.id, operations: [] };
        });
      },
      observe(rows) {
        count({ premiumGuardGroupObservations: 1 });
        const matches: { guard: IndexedPremiumGuard; row: (typeof rows)[number] }[] = [];
        for (const row of rows) {
          const { source } = row;
          for (const guard of select(g => g.period.end <= source.periodStart, g => g.period.start < source.periodEnd))
            matches.push({ guard, row });
        }
        matches.sort((a, b) => a.guard.order - b.guard.order);
        for (const { guard, row: { source, members } } of matches) {
          count({ premiumGuardObservations: 1 });
          inspectPremium(read(guard), source, members);
        }
      },
    };
  };
  const plan: (HouseholdKernelParticipant | PremiumGuardGroup)[] = [];
  let pending: IndexedPremiumGuard[] = [];
  for (const [order, participant] of participants.entries()) {
    const guard = indexGuard(participant, order);
    if (guard) {
      const month = guard.binding.context.eventAt.slice(0, 7);
      const due = dueMonths.get(month) ?? [];
      due.push(guard);
      dueMonths.set(month, due);
    }
    if (guard && useGroups) pending.push(guard);
    else {
      if (pending.length) plan.push(group(pending));
      pending = [];
      plan.push(participant);
    }
  }
  if (pending.length) plan.push(group(pending));
  return { dispatch: plan, hasInvalidBinding: participant => mismatches.has(participant), validateDueBinding(participant, period) {
    const due = mismatches.get(participant);
    if (due !== undefined && due >= period.start && due < period.end) reject("PREMIUM_ORIGINAL_NOT_QUALIFIED");
  }, verifyCommitted(state, period, durableOnly = false) {
    for (const [participant, due] of mismatches) if ((!durableOnly || ownedParticipants.get(participant)?.binding.recognitionProof !== undefined) &&
      due >= period.start && due < period.end) reject("PREMIUM_ORIGINAL_NOT_QUALIFIED");
    for (const guard of dueMonths.get(period.start.slice(0, 7)) ?? []) {
      if (durableOnly && guard.binding.recognitionProof === undefined) continue;
      const { source, context } = guard.binding;
      if (context.eventAt < period.start || context.eventAt >= period.end) continue;
      const { original } = guard.original();
      const { expenseId, occurrenceId, claimId, period: originalPeriod, recognition, settlement } = original;
      const evidence = qualifyHouseholdExpense(source, context, { expenseId, occurrenceId, claimId, period: originalPeriod, recognition, settlement });
      const claim = state.obligations[claimId];
      const paid = state.d2PostedTransactions?.[settlement.id];
      const recognized = state.d2PostedTransactions?.[recognition.id];
      const expected = paid ? evidence : unfundedHealthPremiumEvidence(evidence, occurrenceId as GeneratedOccurrenceKey);
      const archive = paid ?? recognized;
      const requiresArchive = paid !== undefined || guard.binding.recognitionProof !== undefined;
      const amount = recognition.legs[0]!.amount;
      const payable = recognition.legs[1];
      if (!claim || claim.kind !== "obligation" || claim.category !== "expense_payable" ||
          claim.economicOwnerId !== context.personId || claim.recognizedAt !== context.eventAt || !claim.originalAmount.equals(amount) ||
          payable?.type !== "liability" || claim.balanceEntityId !== payable.entityId ||
          !claim.outstandingAmount.equals(paid ? Money.zero(amount.currency) : amount) || claim.settlementIds.length !== (paid ? 1 : 0) ||
          (paid !== undefined && claim.settlementIds[0] !== context.eventId) ||
          !state.identities.postedTransactionIds.includes(recognition.id) ||
          !state.identities.generatedOccurrenceKeys.includes(occurrenceId as GeneratedOccurrenceKey) ||
          (requiresArchive && (!archive || archive.registration.kind !== "household_domain" || !same(archive.registration.evidence, expected) ||
            !same(archive.transaction, paid ? settlement : recognition))) || (!requiresArchive && archive !== undefined) ||
          (paid !== undefined && recognized !== undefined))
        reject("PREMIUM_COMMITTED_DUE_MISMATCH");
    }
  } };
}

/** Optional physical adapter: all money is executed by VS2. Each confirmed occurrence gets
 * one month-bounded recurring stream, preserving identities across split requests/replay.
 * Exact reattachment replaces the stream; changed or renamed sources must qualify again.
 */
export function attachAftertaxPremiums(input: AftertaxPremiumInput) {
  const { kernel, request } = input;
  const diagnostics: PremiumDiagnostic[] = [];
  const admitted: string[] = [];
  const diagnose = (coverageId: string, code: string, fact: string) => {
    const coverage = request.coverages.find(c => c.id === coverageId);
    diagnostics.push(Object.freeze({ diagnosticCode: code, sourceEntityPath: `coverages/${encodeURIComponent(coverageId)}`,
      period: Object.freeze({ ...request.period }), affectedOutput: "net_cash", coverage: "incomplete",
      missingFacts: Object.freeze([fact]), ruleSnapshotId: coverage?.quote?.source?.ruleSnapshotId ?? "unavailable",
      traceRefs: Object.freeze([coverageId, coverage?.quote?.quoteId ?? "unavailable"]) }));
  };
  const result = (next = kernel, domainDiagnostics: readonly PremiumDiagnostic[] = []) => Object.freeze({
    contractVersion: "d2-shared/v1" as const, diagnosticSeam: "S7" as const,
    kernel: next, admittedOperationIds: Object.freeze([...admitted]), diagnostics: Object.freeze([...diagnostics]),
    domainDiagnostics: Object.freeze([...domainDiagnostics]), netCashCoverage: diagnostics.length ? "incomplete" as const : "complete" as const,
  });
  if (request.coverages.length === 0 && input.confirmed.length === 0) return result();
  let quoted: ReturnType<typeof proposePremiums>;
  try { civilDate(input.asOf); quoted = proposePremiums(request); }
  catch {
    for (const coverage of request.coverages) diagnose(coverage.id, "PREMIUM_REQUEST_INVALID", "valid run asOf and reconciled source quote, currency, membership and recurrence");
    return result();
  }
  for (const diagnostic of quoted.diagnostics.filter(d => d.affectedOutput === "quoted_premium")) diagnostics.push(diagnostic);
  const cash = kernel.cash?.input;
  if (!cash || cash.householdId !== request.householdId
    || request.period.start < kernel.horizon.start.slice(0, 10)
    || request.period.endExclusive > (kernel.horizon.periods.at(-1)?.end.slice(0, 10) ?? "")) {
    for (const coverage of request.coverages) diagnose(coverage.id, "COMPILED_HOUSEHOLD_REQUIRED", "existing matching VS2 household and a request within its compiled horizon");
    return result(kernel, quoted.diagnostics);
  }
  let expenses = [...cash.expenses];
  let participants = [...(kernel.executable.participants ?? [])];
  for (const coverage of [...request.coverages].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    if (coverage.endExclusive <= request.period.start || coverage.start >= request.period.endExclusive) continue;
    const proposals = quoted.proposals.filter(p => p.coverageId === coverage.id);
    let candidate = [...expenses];
    const guards: HouseholdKernelParticipant[] = [];
    const accepted: string[] = [];
    try {
      if (coverage.planFamily !== "health_insurance" || coverage.medicare || coverage.route.kind !== "aftertax_bank")
        throw new Error("UNSUPPORTED_PREMIUM_ROUTE: non-Medicare aftertax_bank only; payroll, SSA and IRMAA need their integration owners");
      if ([coverage.start, coverage.endExclusive, request.period.start, request.period.endExclusive].some(d => !d.endsWith("-01")) ||
          (coverage.quote.schedule.frequency !== "monthly" || coverage.quote.schedule.interval !== 1) &&
          !input.confirmed.some(row => row.proposal.coverageId === coverage.id && row.householdExpenseSource !== undefined))
        throw new Error("UNSUPPORTED_PREMIUM_SCHEDULE: full calendar month coverage and monthly recurrence required");
      for (const p of proposals) {
        const start = civilDate(`${p.effectiveAt.slice(0, 7)}-01`);
        const end = monthEnd(p.effectiveAt);
        const confirmations = input.confirmed.filter(b => b.proposal.operationId === p.operationId);
        const b = confirmations[0];
        if (confirmations.length !== 1 || !b || !same(b.proposal, p)) throw new Error("CONFIRMED_QUOTE_REQUIRED: exact regenerated C1 proposal confirmation");
        if (!b.householdExpenseSource && (coverage.quote.schedule.frequency !== "monthly" || coverage.quote.schedule.interval !== 1))
          throw new Error("UNSUPPORTED_PREMIUM_SCHEDULE: non-monthly premiums require the independently sourced occurrence");
        const sources = [p.source, coverage.route.evidence, ...coverage.eligibility.map(e => e.evidence),
          ...p.coordinationEvidence.map(e => e.evidence), b.bank.evidence, b.payable.evidence];
        if (!sources.every(s => qualified(s, input.asOf, start, end))) throw new Error("SOURCE_ASOF_REQUIRED: verified effective sources known at run asOf");
        const account = kernel.executable.reconciledOpeningState.accounts[b.bank.accountId];
        const payable = kernel.executable.reconciledOpeningState.liabilities[b.payable.liabilityId];
        Currency.of(cash.baseCurrency.code);
        if (b.bank.classification !== "BANK" || b.bank.householdId !== p.householdId || b.bank.payerId !== p.payerId
          || b.bank.accountId !== coverage.route.sourceAccountId || !account || account.id !== b.bank.accountId
          || !["checking", "savings"].includes(account.kind) ||
          (account.ownerId !== p.payerId && (!b.householdExpenseSource || account.ownerId !== p.householdId))
          || !payable || payable.id !== b.payable.liabilityId || b.payable.householdId !== p.householdId
          || b.payable.payerId !== p.payerId || b.payable.coverageId !== p.coverageId)
          throw new Error("SOURCED_BANK_PAYABLE_REQUIRED: existing explicitly owned BANK and coverage-qualified payable liability");
        if (b.householdExpenseSource) {
          const ctx = input.runContext;
          if (!ctx || ctx.asOf.slice(0, 10) !== input.asOf) throw new Error("PREMIUM_RUN_CONTEXT_REQUIRED");
          const context: HouseholdBankEventContext = { runId: ctx.runId, asOf: ctx.asOf, dataCutoff: ctx.dataCutoff,
            householdId: cash.householdId, personId: domainId("person", p.payerId), bankAccountId: b.bank.accountId,
            direction: "debit", eventAt: at(p.effectiveAt), eventId: `settlement:obligation:recognition:expense:${b.expenseId}:${at(p.effectiveAt)}` };
          const d = readPremiumOriginal(b.householdExpenseSource.original, context);
          const { householdExpenseSource: _source, ...confirmation } = b;
          if (!same(d.request, request) || !same(d.confirmation, confirmation)) throw new Error("PREMIUM_ORIGINAL_BINDING_CHANGED");
          const { expenseId, occurrenceId, claimId, period, recognition, settlement } = d.original;
          const evidence = qualifyHouseholdExpense(b.householdExpenseSource, context,
            { expenseId, occurrenceId, claimId, period, recognition, settlement });
          if (account.ownerId !== (evidence.route.personOwnerId ?? context.householdId) || account.kind !== evidence.route.accountKind)
            throw new Error("PREMIUM_BANK_OWNER_CHANGED");
          const guard = premiumGuard({ source: b.householdExpenseSource, context,
            ...(input.recognitionProof === undefined ? {} : { recognitionProof: input.recognitionProof }) });
          const prior = participants.find(p => p.id === guard.id);
          if (prior) {
            const originalGuard = ownedParticipants.get(prior);
            if (!originalGuard || !same(originalGuard.binding, ownedParticipants.get(guard)!.binding))
              throw new Error("PREMIUM_SOURCE_BINDING_CHANGED");
          }
          if (!prior) guards.push(guard);
        }
        if (cash.baseCurrency.minorUnitScale !== 2 || ![p.memberAmount, p.grossAmount, p.employerAmount, account.cash, payable.balance]
          .every(m => m instanceof Money && m.currency.equals(cash.baseCurrency) && m.amount.fitsScale(2)))
          throw new Error("CENT_CURRENCY_REQUIRED: one known compiled currency with exact cents");
        if (!Number.isSafeInteger(b.settlementPriority)) throw new Error("PRIORITY_REQUIRED: explicit VS2 settlement priority");
        if (Object.values(kernel.executable.reconciledOpeningState.obligations).some(claim =>
          claim.recognizedAt >= at(start) && claim.recognizedAt < at(end)
          && claim.traceRefs?.some(r => r.traceId === p.quoteId || r.traceId === p.source.ruleSnapshotId)))
          throw new Error("ALREADY_RECOGNIZED_PREMIUM: opening state already contains a source-linked claim for this month");
        const ids = [domainId("expense", b.expenseId), ...Object.values(b.primitiveIds).map(id => domainId("primitive-instance", id))];
        if (ids.length !== 4 || new Set(ids).size !== ids.length || b.primitiveIds.activation || b.primitiveIds.termination)
          throw new Error("IDENTITY_COLLISION: distinct expense and three primitive identities required");
        const trace = `d2:aftertax-premium:${canonicalSerialize([p.householdId, p.payerId, p.coverageId, p.planId, p.quoteId, p.effectiveAt, p.source, p.memberIds])}`;
        const stream: RecurringExpenseStream = {
          id: b.expenseId, ownerId: b.householdExpenseSource ? domainId("person", p.payerId) : cash.householdId,
          ...(b.householdExpenseSource === undefined ? {} : { householdExpenseSource: b.householdExpenseSource }), paymentAccountId: b.bank.accountId,
          ...(b.householdExpenseSource === undefined || input.recognitionProof === undefined ? {} : { recognitionProof: input.recognitionProof }),
          payableLiabilityId: b.payable.liabilityId, baseMonthlyAmount: p.memberAmount, start: at(start), end: at(end),
          recurrence: { kind: "utc_monthly", anchor: at(p.effectiveAt), invalidDayPolicy: "skip" },
          inflationRate: Rate.fromDecimal("0", rateConvention.effectiveAnnual()), inflationBaseAt: at(p.effectiveAt),
          fundingPolicy: createFundingPolicy({ id: fundingPolicyId(trace), orderedSources: [{ kind: "cash_account", accountId: b.bank.accountId }],
            allowPartial: false, insufficientFundsBehavior: "unfunded" }),
          settlementPriority: b.settlementPriority, primitiveIds: { ...b.primitiveIds },
          sourceTraceRefs: [...new Set([trace, ...p.traceRefs, b.bank.evidence.ruleSnapshotId, b.payable.evidence.ruleSnapshotId])]
            .sort().map(id => calculationTraceRef(calculationTraceId(id))),
        };
        const prior = candidate.find(s => s.id === stream.id);
        if (prior && same(prior, stream)) candidate = candidate.filter(s => s.id !== stream.id);
        const equivalent = new Set<string>();
        for (const other of [...cash.incomes, ...candidate]) {
          if (other.start >= at(end) || (other.end ?? kernel.horizon.periods.at(-1)!.end) <= at(start)) continue;
          // A regular salary/income stream cannot itself be the member premium
          // expense. Demand representation proof only when an income is explicitly
          // linked to this quote/source; ordinary independent income remains valid.
          if (!("paymentAccountId" in other) && !(other.sourceTraceRefs ?? []).some(ref =>
            ref.traceId === p.quoteId || ref.traceId === p.source.ruleSnapshotId ||
            ref.traceId.startsWith("d2:aftertax-premium:"))) continue;
          for (const priorTrace of other.sourceTraceRefs ?? []) {
            if (!priorTrace.traceId.startsWith("d2:aftertax-premium:")) continue;
            const identity: unknown = JSON.parse(priorTrace.traceId.slice("d2:aftertax-premium:".length));
            if (!Array.isArray(identity) || !Array.isArray(identity[7])) throw new Error("REPRESENTATION_PROOF_REQUIRED: invalid prior premium provenance");
            if (identity[0] !== p.householdId) throw new Error("HOUSEHOLD_MISMATCH: prior premium provenance");
            if (identity[3] === p.planId) throw new Error("DUPLICATE_PREMIUM: existing plan/month obligation");
            const shared = p.memberIds.filter(member => identity[7].includes(member));
            if (shared.some(member => !p.coordinationEvidence.some(e => e.memberId === member && e.coverageIds.includes(String(identity[2])))))
              throw new Error("OVERLAP_COORDINATION_REQUIRED: existing premium needs explicit shared-member coordination");
          }
          const proofs = input.representations.filter(r => r.operationId === p.operationId && r.streamId === other.id);
          const proof = proofs[0];
          if (proofs.length !== 1 || !proof || proof.quoteId !== p.quoteId || !qualified(proof.evidence, input.asOf, start, end)
            || !other.sourceTraceRefs?.some(r => r.traceId === proof.streamSourceTraceId)
            || !nonempty(proof.streamSourceTraceId)) throw new Error("REPRESENTATION_PROOF_REQUIRED: source-linked equivalence or distinct-obligation evidence for overlapping generic streams");
          if (proof.relationship === "distinct_obligation") {
            if (proof.evidence.ruleSnapshotId !== proof.streamSourceTraceId
              || proof.streamSourceTraceId === p.source.ruleSnapshotId || proof.streamSourceTraceId === trace
              || other.sourceTraceRefs?.some(r => r.traceId === p.quoteId || r.traceId === p.source.ruleSnapshotId))
              throw new Error("DUPLICATE_PREMIUM: distinct obligation needs its own source, not a renamed premium quote");
          } else {
            if (!("paymentAccountId" in other) || proof.streamSourceTraceId !== p.source.ruleSnapshotId
              || !same({ ...other, id: stream.id, primitiveIds: stream.primitiveIds, sourceTraceRefs: stream.sourceTraceRefs,
                fundingPolicy: stream.fundingPolicy }, stream)
              || !same(other.fundingPolicy.orderedSources, stream.fundingPolicy.orderedSources)
              || other.fundingPolicy.allowPartial || other.fundingPolicy.insufficientFundsBehavior !== "unfunded")
              throw new Error("EQUIVALENCE_MISMATCH: complete bounded expense amount, dates, bank, payable and funding semantics must match");
            equivalent.add(other.id);
          }
        }
        candidate = candidate.filter(s => !equivalent.has(s.id));
        const occupied = identityStrings({ ...kernel.executable, cashFlowInput: { ...cash, expenses: candidate } });
        if (ids.some(id => occupied.has(id))) throw new Error("IDENTITY_COLLISION: identity already used by the compiled household");
        candidate.push(stream);
        accepted.push(p.operationId);
      }
      expenses = candidate;
      participants.push(...guards);
      admitted.push(...accepted);
    } catch (error) {
      diagnose(coverage.id, "AFTERTAX_PREMIUM_NOT_ADMITTED", error instanceof Error ? error.message : "source qualification failed");
    }
  }
  for (const b of input.confirmed) if (!quoted.proposals.some(p => p.operationId === b.proposal.operationId))
    diagnose(b.proposal.coverageId, "STALE_PREMIUM_CONFIRMATION", "confirmation must belong to the current effective request");
  if (admitted.length === 0) return result(kernel, quoted.diagnostics);
  expenses.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (same(expenses, cash.expenses) && participants.length === (kernel.executable.participants ?? []).length) return result(kernel, quoted.diagnostics);
  return result(applyHouseholdExecutionOverlay(kernel, { cashFlowInput: { ...cash, expenses }, participants }), quoted.diagnostics);
}
