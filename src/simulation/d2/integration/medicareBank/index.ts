import { accountingTransactionId } from "../../../../accounting/index.js";
import { ValidationError } from "../../../../diagnostics/index.js";
import { registerHouseholdCallbackOwner, type AuthoritativeState } from "../../../../state/index.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../funding/index.js";
import { domainId, generatedOccurrenceKey } from "../../../../identity/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../lineage/index.js";
import { civilDate, instant, type CivilDate } from "../../../../time/index.js";
import { Money, Rate, USD, rateConvention } from "../../../../values/index.js";
import { applyHouseholdExecutionOverlay, householdPreparationAttempt, householdPreparedExpense, type CompiledHouseholdKernel, type HouseholdKernelParticipant } from "../../../householdExecution.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { canonicalSerialize } from "../../../run.js";
import { taxDiagnostic, taxOutputCapabilities } from "../../../tax/contracts.js";
import type { RecurringExpenseStream } from "../../../verticalSlice2.js";
import { composeMedicareObligations, type MedicareCoordinationRequest, type MedicareObligation } from "../../health/medicare/coordination/index.js";
import type { EffectivePeriod, MedicareElection, PremiumSource } from "../../health/premiums/index.js";
import type { PremiumRepresentation } from "../aftertaxPremiums/index.js";
import type { SsaMedicareInput } from "../ssaMedicare/index.js";
import type { HouseholdExpenseSourceRef } from "../householdBank/expenses.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { irmaaOriginalDigest } from "../../health/medicare/originalBinding/index.js";
import { irmaaPinKey, isDedicatedMedicareExpense, readMedicareBankIrmaa, requireIrmaa, requireIrmaaCandidate,
  requireIrmaaExpenseAddress, validateIrmaaPin, type ConsumedIrmaaFacts, type MedicareBankIrmaaPin } from "./originalSources.js";
import { medicareBankCodecV2, medicareBankV2, registerMedicareBankInventoryReader } from "./routeInventory.js";
export { medicareBankIrmaaExpenseDigest, registerMedicareBankIrmaaExpensePublisher, registerMedicareBankIrmaaOriginals,
  type MedicareBankExpenseAddress, type MedicareBankIrmaaPin, type MedicareBankIrmaaExpenseOriginal,
  type MedicareBankIrmaaExpensePublisher, type MedicareBankPremiumFacts } from "./originalSources.js";

/** Confirmation is not posting authority: the raw C1/C2 request is re-derived. */
export interface ConfirmedMedicareBankPremium {
  /** Independent CMS/enrollment/IRMAA original consumed by actual VS2. */
  readonly householdExpenseSource?: HouseholdExpenseSourceRef;
  readonly obligation: MedicareObligation;
  readonly expenseId: RecurringExpenseStream["id"];
  readonly primitiveIds: RecurringExpenseStream["primitiveIds"];
  readonly settlementPriority: number;
  readonly bank: { readonly accountId: RecurringExpenseStream["paymentAccountId"];
    readonly householdId: string; readonly payerId: string; readonly classification: "BANK"; readonly evidence: PremiumSource };
  readonly payable: { readonly liabilityId: RecurringExpenseStream["payableLiabilityId"];
    readonly householdId: string; readonly payerId: string; readonly coverageId: string;
    readonly personId: string; readonly part: MedicareElection; readonly recipientId: string;
    readonly quoteId: string; readonly period: EffectivePeriod; readonly evidence: PremiumSource };
}
interface SourceBinding {
  readonly request: MedicareCoordinationRequest;
  readonly asOf: CivilDate;
  readonly confirmed: readonly ConfirmedMedicareBankPremium[];
  /** Legacy v1 bindings with no elections used one empty-list identity. */
  readonly scopedEmptyInventory?: true;
  readonly version?: typeof medicareBankV2;
  readonly irmaaPins?: readonly MedicareBankIrmaaPin[];
}
export interface MedicareBankInput extends SourceBinding {
  readonly kernel: CompiledHouseholdKernel;
  readonly representations: readonly PremiumRepresentation[];
}
const at = (s: string) => instant(`${s}T00:00:00.000Z`);
const same = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
const text = (s: string) => typeof s === "string" && s.trim().length > 0;
const prefix = "d2:medicare-bank-key:";
const bindingPrefix = "d2:medicare-bank-binding:";
const participantPrefix = "d2_medicare_bank:";
const memberMonth = (personId: string, start: CivilDate) => JSON.stringify([personId, start]);
const householdMemberMonth = (householdId: string, personId: string, date: string) =>
  JSON.stringify([householdId, personId, date.slice(0, 7)]);
const containsDate = (period: EffectivePeriod, date: string) =>
  period.start <= date.slice(0, 10) && date.slice(0, 10) < period.endExclusive;
const premiumKey = (traceId: string): { householdId: string; personId: string; month: CivilDate } | undefined => {
  if (!traceId.startsWith(prefix)) return undefined;
  try {
    const key: unknown = JSON.parse(traceId.slice(prefix.length));
    if (Array.isArray(key) && key.length === 5 && key[0] === "medicare" &&
      typeof key[1] === "string" && typeof key[2] === "string" && typeof key[4] === "string")
      return { householdId: key[1], personId: key[2], month: civilDate(key[4]) };
  } catch { /* A malformed marker proves no identity. */ }
  return undefined;
};
// One index over pre-existing claims/payment receipts for this execution
// attempt. Live occurrences are checked through their actual operation facts.
const attemptPremiumMonths = new WeakMap<object, ReadonlySet<string>>();
const openingPremiumMonths = (state: AuthoritativeState): ReadonlySet<string> => {
  const keys = new Set<string>();
  for (const claim of Object.values(state.obligations)) {
    if (claim.category !== "expense_payable" ||
      !claim.originatingRecognitionId.startsWith("recognition:expense:") ||
      claim.id !== `obligation:${claim.originatingRecognitionId}`) continue;
    for (const { traceId } of claim.traceRefs ?? []) {
      const key = premiumKey(traceId);
      if (key) keys.add(householdMemberMonth(key.householdId, key.personId, key.month));
    }
    // Paid native claims can also be attributed by their independently
    // qualified economic original, even without a Medicare stream marker.
    const paid = state.d2PostedTransactions?.[accountingTransactionId(`tx:settlement:${claim.id}`)];
    if (paid?.registration.kind === "household_domain" && paid.transaction.type === "expense_settlement" &&
      claim.settlementIds.some(id => id === paid.registration.operationId)) {
      const witness = paid.registration.evidence.originals.find(w => w.original.family === "medicare");
      if (witness) keys.add(householdMemberMonth(paid.registration.householdId, witness.beneficiary, paid.transaction.date));
    }
  }
  for (const { payable } of Object.values(state.ssaMedicarePayments ?? {}))
    keys.add(householdMemberMonth(payable.householdId, payable.recipientId, payable.paymentAt));
  return keys;
};
const ownedParticipants = new WeakSet<object>();
registerHouseholdCallbackOwner("medicare_bank", participant => ownedParticipants.has(participant));
const v2Inventories = new WeakMap<HouseholdKernelParticipant, readonly string[]>();
registerMedicareBankInventoryReader(participant => v2Inventories.get(participant));
const exact = (m: Money) => m instanceof Money && m.currency.equals(USD) && m.amount.fitsScale(2) && !m.isNegative();
function fail(code: string, message: string): never {
  throw new ValidationError({ severity: "error", code, message, entityType: "medicare_bank" });
}
// Domain input collections are sets of source facts, never execution priority.
const ordered = <T>(value: T): T => {
  if (value === null || typeof value !== "object" || value instanceof Money) return value;
  if (Array.isArray(value)) return value.map(v => ordered(v)).sort((a, b) => canonicalSerialize(a).localeCompare(canonicalSerialize(b))) as T;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ordered(v)])) as T;
};
const knownBy = (value: unknown, date: string): boolean => {
  if (value === null || typeof value !== "object" || value instanceof Money) return true;
  return Object.entries(value).every(([key, v]) => key === "asOf" && typeof v === "string"
    ? v <= date.slice(0, 10) : knownBy(v, date));
};
const qualified = (s: PremiumSource, cutoff: CivilDate, period: EffectivePeriod) => {
  civilDate(s.start); civilDate(s.endExclusive); civilDate(s.asOf);
  return s.projectionStatus === "verified" && s.jurisdiction === "US" && s.asOf <= cutoff
    && s.start <= period.start && s.endExclusive >= period.endExclusive
    && [s.ruleSnapshotId, s.ruleFamily, s.sourcePublication, s.version].every(text);
};
const identities = (v: unknown, found = new Set<string>()): Set<string> => {
  if (typeof v === "string") found.add(v);
  else if (v !== null && typeof v === "object") for (const x of Object.values(v)) identities(x, found);
  return found;
};

function qualify(binding: SourceBinding) {
  civilDate(binding.asOf);
  const result = composeMedicareObligations(binding.request);
  if (result.medicareTotalCoverage !== "complete" || result.diagnostics.length)
    fail("MEDICARE_SOURCE_INCOMPLETE", "Complete event-known C1/C2 inventory, base quote, CMS lookback and IRMAA required");
  if (!knownBy(binding.request, binding.asOf)) fail("MEDICARE_SOURCE_AFTER_CUTOFF", "All supplied sources must be known by run asOf");
  const positive = result.obligations.filter(o => o.memberObligation.isPositive());
  if (result.obligations.some(o => o.intendedRoute.kind !== "aftertax_bank")
    || positive.length !== binding.confirmed.length
    || new Set(binding.confirmed.map(b => b.obligation.claimId)).size !== binding.confirmed.length)
    fail("MEDICARE_BANK_ROUTE_REQUIRED", "Exclusive monthly BANK intent and exact positive confirmation set required");
  if (new Set(result.memberMonths.map(m => memberMonth(m.personId, m.period.start))).size !== result.memberMonths.length)
    fail("MEDICARE_SOURCE_INCOMPLETE", "Each Medicare member/month requires one exhaustive source inventory");
  for (const o of result.obligations) {
    const withIrmaa = o.part === "part_b" || o.part === "part_d";
    if (![o.memberBase, o.surcharge, o.memberObligation].every(exact)
      || !o.memberBase.plus(o.surcharge).equals(o.memberObligation)
      || (withIrmaa ? !o.irmaa || !o.irmaa.monthlySurcharge.equals(o.surcharge) : o.irmaa !== null || !o.surcharge.isZero()))
      fail("MEDICARE_CENTS_REQUIRED", "Exact USD member base and only the applicable Part-specific monthly IRMAA");
  }
  const occupied = new Set<string>();
  for (const o of positive) {
    const b = binding.confirmed.find(c => c.obligation.claimId === o.claimId);
    if (!b || !same(ordered(b.obligation), ordered(o))) fail("MEDICARE_CONFIRMATION_MISMATCH", "Exact regenerated member/Part/month/base/IRMAA confirmation required");
    const p = b.payable, bank = b.bank;
    if (b.householdExpenseSource && (b.householdExpenseSource.original.family !== "medicare"
      || b.householdExpenseSource.beneficiary !== o.personId))
      fail("MEDICARE_SOURCE_INCOMPLETE", "Household premiums require the beneficiary's independently published Medicare original");
    if (o.intendedRoute.kind !== "aftertax_bank" || bank.classification !== "BANK"
      || bank.accountId !== o.intendedRoute.sourceAccountId || bank.householdId !== o.householdId || bank.payerId !== o.payerId
      || p.householdId !== o.householdId || p.payerId !== o.payerId || p.personId !== o.personId
      || p.part !== o.part || p.coverageId !== o.coverageId || p.recipientId !== o.recipientId
      || p.quoteId !== o.quoteId || !same(p.period, o.period)
      || ![bank.evidence, p.evidence].every(s => qualified(s, o.effectiveAt < binding.asOf ? o.effectiveAt : binding.asOf, o.period)))
      fail("MEDICARE_BANK_PAYABLE_MISMATCH", "Event-known owned BANK and exact member/Part/provider/quote/month payable evidence required");
    if (!Number.isSafeInteger(b.settlementPriority) || b.settlementPriority < 0)
      fail("MEDICARE_PRIORITY_REQUIRED", "Explicit nonnegative VS2 settlement priority required");
    const ids = [domainId("expense", b.expenseId), ...Object.values(b.primitiveIds).map(id => domainId("primitive-instance", id))];
    if (ids.length !== 4 || new Set(ids).size !== 4 || ids.some(id => occupied.has(id))
      || !Object.keys(b.primitiveIds).every(k => ["indexGrowth", "inflationLink", "recurrence"].includes(k)))
      fail("MEDICARE_IDENTITY_COLLISION", "Distinct expense and three primitive identities required");
    for (const id of ids) occupied.add(id);
    if (binding.confirmed.some(c => c !== b && c.bank.accountId === bank.accountId
      && c.obligation.effectiveAt === o.effectiveAt && c.settlementPriority === b.settlementPriority))
      fail("MEDICARE_PRIORITY_REQUIRED", "Same BANK/date Parts need distinct authored priorities");
  }
  qualifyIrmaaBinding(binding, result.obligations);
  return result;
}

function qualifyIrmaaBinding(binding: SourceBinding, rows: readonly MedicareObligation[]): void {
  if (!Object.hasOwn(binding, "version") && !Object.hasOwn(binding, "irmaaPins")) {
    requireIrmaa(binding.confirmed.every(b => !b.householdExpenseSource || !isDedicatedMedicareExpense(b.householdExpenseSource)),
      "The dedicated IRMAA expense publisher requires Medicare BANK v2");
    return;
  }
  const pins = binding.irmaaPins;
  requireIrmaa(binding.version === medicareBankV2 && Array.isArray(pins) &&
    Object.keys(binding).every(key => ["request", "asOf", "confirmed", "scopedEmptyInventory", "version", "irmaaPins"].includes(key)),
    "Unknown Medicare BANK original binding version or fields");
  const legalRows = rows.filter(o => o.part === "part_b" || o.part === "part_d");
  const byKey = new Map(legalRows.map(row => [irmaaPinKey(row), row]));
  const positives = new Map(binding.confirmed.map(b => [irmaaPinKey(b.obligation), b]));
  requireIrmaa(pins.length === legalRows.length && new Set(pins.map(pin => irmaaPinKey(pin.query))).size === pins.length,
    "Every elected B/D requires exactly one original pin, including zero");
  const byMemberMonth = new Map<string, MedicareBankIrmaaPin[]>();
  const births = new Map<string, CivilDate>();
  for (const pin of pins) {
    const key = irmaaPinKey(pin.query), row = byKey.get(key);
    requireIrmaa(row !== undefined && pin.query.knownAt.slice(0, 10) <= binding.asOf,
      "Original pin is outside the exact elected inventory or attachment cutoff");
    validateIrmaaPin(pin, row);
    const birth = births.get(row.personId);
    requireIrmaa(birth === undefined || birth === pin.query.birthDate, "IRMAA pins disagree on the beneficiary birth date");
    births.set(row.personId, pin.query.birthDate);
    const month = memberMonth(row.personId, row.period.start);
    const group = byMemberMonth.get(month) ?? [];
    group.push(pin);
    byMemberMonth.set(month, group);
  }
  for (const group of byMemberMonth.values()) {
    for (const pin of group) {
      const confirmation = positives.get(irmaaPinKey(pin.query));
      if (confirmation) requireIrmaaExpenseAddress(confirmation, pin, group.filter(peer => peer !== pin));
    }
  }
  requireIrmaa(binding.confirmed.every(b => b.obligation.irmaa !== null ||
    !b.householdExpenseSource || !isDedicatedMedicareExpense(b.householdExpenseSource)),
    "The dedicated IRMAA expense publisher requires a B/D obligation");
}

function verifyAttachmentOriginals(binding: SourceBinding, rows: readonly MedicareObligation[]): void {
  if (binding.version !== medicareBankV2) return;
  reconcileIrmaaOriginals(binding.request.irmaa, rows, binding.irmaaPins!);
  for (const b of binding.confirmed) {
    if (b.obligation.irmaa !== null) requireIrmaa(isDedicatedMedicareExpense(b.householdExpenseSource!),
      "No dedicated IRMAA original expense authority is registered at the confirmed address");
  }
}

function reconcileIrmaaOriginals(request: ConsumedIrmaaFacts, rows: readonly MedicareObligation[],
  pins: readonly MedicareBankIrmaaPin[]): void {
  const observed = new Map(pins.map(pin => [irmaaPinKey(pin.query),
    { pin, legal: readMedicareBankIrmaa(pin, pin.query.knownAt) }]));
  const union = <T>(facts: readonly T[]) => [...new Map(facts.map(f => [irmaaOriginalDigest(f), f])).values()];
  const admissions = [...observed.values()].map(entry => entry.legal);
  const facts: ConsumedIrmaaFacts = {
    enrollments: union(admissions.flatMap(a => a.enrollments)),
    rules: union(admissions.flatMap(a => a.rules)),
    histories: union(admissions.flatMap(a => a.histories)),
    overrides: union(admissions.flatMap(a => a.overrides)),
  };
  for (const key of ["enrollments", "rules", "histories", "overrides"] as const)
    requireIrmaa(irmaaOriginalDigest(facts[key]) === irmaaOriginalDigest(request[key]),
      `Scoped IRMAA ${key} differs from the union of independently consumed originals`);
  for (const row of rows) {
    if (row.irmaa === null) continue;
    const { pin, legal } = observed.get(irmaaPinKey(row))!;
    requireIrmaaCandidate(row, pin.query, { ...legal, enrollments: facts.enrollments.filter(e =>
      e.personId === row.personId && e.start < row.period.endExclusive && row.period.start < e.endExclusive) });
  }
  for (const admission of admissions) admission.verify();
}

function dueIrmaaFacts(request: MedicareCoordinationRequest["irmaa"], { personId, period }: MedicareObligation): ConsumedIrmaaFacts {
  const overlaps = (fact: EffectivePeriod) => fact.start < period.endExclusive && period.start < fact.endExclusive;
  const rules = request.rules.filter(r => r.taxYear === request.taxYear && overlaps(r.source));
  const overrides = request.overrides.filter(o => o.personId === personId && o.premiumTaxYear === request.taxYear && overlaps(o));
  return {
    enrollments: request.enrollments.filter(e => e.personId === personId && overlaps(e)),
    rules,
    // A return used in another month can coexist with this month's grant.
    histories: overrides.length ? [] : request.histories.filter(h => h.personId === personId && rules.some(r => r.lookbackTaxYear === h.taxYear)),
    overrides,
  };
}
const guardId = (result: ReturnType<typeof qualify>, binding: SourceBinding) => `${participantPrefix}${canonicalSerialize(
  binding.scopedEmptyInventory ? result.memberMonths.map(m => memberMonth(m.personId, m.period.start)).sort()
    : result.obligations.map(o => o.claimId).sort())}`;

function streamFor(b: ConfirmedMedicareBankPremium): RecurringExpenseStream {
  const o = b.obligation, trace = `${bindingPrefix}${b.householdExpenseSource ? `sha256:${sha256(canonicalSerialize(b))}` : canonicalSerialize(b)}`;
  return {
    id: b.expenseId, ownerId: domainId("person", b.householdExpenseSource ? o.payerId : o.personId), paymentAccountId: b.bank.accountId,
    ...(b.householdExpenseSource ? { householdExpenseSource: b.householdExpenseSource } : {}),
    payableLiabilityId: b.payable.liabilityId, baseMonthlyAmount: o.memberObligation,
    start: at(o.period.start), end: at(o.period.endExclusive),
    recurrence: { kind: "utc_monthly", anchor: at(o.effectiveAt), invalidDayPolicy: "skip" },
    inflationRate: Rate.fromDecimal("0", rateConvention.effectiveAnnual()), inflationBaseAt: at(o.effectiveAt),
    fundingPolicy: createFundingPolicy({ id: fundingPolicyId(trace), orderedSources: [{ kind: "cash_account", accountId: b.bank.accountId }],
      allowPartial: false, insufficientFundsBehavior: "unfunded" }),
    primitiveIds: { ...b.primitiveIds }, settlementPriority: b.settlementPriority,
    sourceTraceRefs: [...new Set([`${prefix}${o.claimId}`, trace, ...o.traceRefs, o.claimId,
      b.bank.evidence.ruleSnapshotId, b.payable.evidence.ruleSnapshotId])].sort().map(s => calculationTraceRef(calculationTraceId(s))),
  };
}

/** Source/order guard only. Financial execution stays in unchanged VS2. */
function sourceGuard(configuration: SourceBinding): HouseholdKernelParticipant {
  const binding = immutableConfiguration(ordered(configuration)), composed = qualify(binding), months = composed.memberMonths;
  const id = guardId(composed, binding);
  const v2 = binding.version === medicareBankV2;
  if (v2) requireIrmaa(composed.obligations.length === 0
    ? binding.scopedEmptyInventory === true : !Object.hasOwn(binding, "scopedEmptyInventory"),
    "Medicare BANK v2 inventory identity differs from its composed obligations");
  const monthKeys = new Set(months.map(row => memberMonth(row.personId, row.period.start)));
  const calendarMonths = new Set(months.map(row =>
    householdMemberMonth(binding.request.premiums.householdId, row.personId, row.period.start)));
  const duePins = new Map<string, { pin: MedicareBankIrmaaPin; row: MedicareObligation; source?: HouseholdExpenseSourceRef }[]>();
  const rows = new Map(composed.obligations.map(row => [irmaaPinKey(row), row]));
  const sources = new Map(binding.confirmed.map(b => [b.obligation.claimId, b.householdExpenseSource]));
  for (const pin of binding.irmaaPins ?? []) {
    const key = pin.query.period.start.slice(0, 7), month = duePins.get(key) ?? [];
    const row = rows.get(irmaaPinKey(pin.query))!, source = sources.get(row.claimId);
    month.push({ pin, row, ...(source === undefined ? {} : { source }) });
    duePins.set(key, month);
  }
  const coveragePrefixes = new Map<string, string>();
  if (v2) {
    const byCalendarMonth = new Map<string, string[]>();
    for (const { personId, period } of months) {
      const month = period.start.slice(0, 7), keys = byCalendarMonth.get(month) ?? [];
      keys.push(householdMemberMonth(binding.request.premiums.householdId, personId, period.start));
      byCalendarMonth.set(month, keys);
    }
    for (const [month, keys] of byCalendarMonth)
      coveragePrefixes.set(month, `${participantPrefix}${canonicalSerialize(keys.sort())}:v2`);
  }
  const coveragePrefix = (date: string) => coveragePrefixes.get(date.slice(0, 7)) ?? id;
  const expectedByExpense = new Map(binding.confirmed.map(b => [String(b.expenseId), { b, stream: streamFor(b) }]));
  const expectedRecurrences = new Set(binding.confirmed.map(b => String(b.primitiveIds.recurrence)));
  const ownedTraces = new Set(composed.obligations.flatMap(o => [o.claimId, o.quoteId, `${prefix}${o.claimId}`]));
  const linked = (refs: readonly { traceId: string }[] = []) => refs.some(({ traceId }) => {
    if (ownedTraces.has(traceId)) return true;
    const key = premiumKey(traceId);
    return key?.householdId === binding.request.premiums.householdId && monthKeys.has(memberMonth(key.personId, key.month));
  });
  const matches = (descriptor: Parameters<NonNullable<HouseholdKernelParticipant["observe"]>>[0],
    b: ConfirmedMedicareBankPremium, scenarioId: Parameters<HouseholdKernelParticipant["prepare"]>[0]["scenarioId"]) => {
    const scheduledAt = at(b.obligation.effectiveAt);
    const occurrence = generatedOccurrenceKey({ scenarioId, primitiveInstanceId: b.primitiveIds.recurrence,
      scheduledAt, semanticEffectType: "expense-recognition", economicTargetId: b.expenseId });
    return descriptor.id === `cash-expense:${b.expenseId}:${occurrence}` &&
      descriptor.operationClass === "cash_expense_settlement" && descriptor.sequencingInstant === scheduledAt &&
      descriptor.occurrenceIdentity === occurrence && descriptor.primitiveInstanceId === b.primitiveIds.recurrence &&
      descriptor.resourceAccesses.length === 1 && descriptor.resourceAccesses[0]!.accountId === b.bank.accountId &&
      descriptor.resourceAccesses[0]!.mode === "consume";
  };
  const taxDiagnostics = [taxDiagnostic("medicare_bank_tax_characterization", "Medicare BANK payments are recorded; medical deductibility and projected tax remain unsupported.")];
  const inspect = (descriptor: Parameters<NonNullable<HouseholdKernelParticipant["observe"]>>[0],
    boundExpense: boolean) => {
    if (descriptor.operationClass === "cash_flow:medicare_bank_coverage" &&
      descriptor.id !== `${coveragePrefix(descriptor.sequencingInstant)}:tax:${descriptor.sequencingInstant}`) {
      const suffix = descriptor.id.lastIndexOf(":tax:");
      try {
        const modern = descriptor.id.slice(0, suffix).endsWith(":v2");
        const keys: unknown = JSON.parse(descriptor.id.slice(participantPrefix.length, modern ? suffix - 3 : suffix));
        if (!descriptor.id.startsWith(participantPrefix) || !Array.isArray(keys))
          fail("MEDICARE_CHANGED_BINDING", "Malformed Medicare coverage inventory identity");
        if (keys.some((row: unknown) => {
          if (typeof row !== "string") return false;
          if (modern) return calendarMonths.has(row);
          if (monthKeys.has(row)) return true;
          const key = premiumKey(`${prefix}${row}`);
          return key?.householdId === binding.request.premiums.householdId && monthKeys.has(memberMonth(key.personId, key.month));
        })) fail("MEDICARE_CHANGED_BINDING", "Conflicting executable Medicare inventories for one member/month");
      } catch (error) {
        if (error instanceof ValidationError) throw error;
        fail("MEDICARE_CHANGED_BINDING", "Medicare coverage work lacks an inspectable original inventory identity");
      }
    }
    // The SSA adapter's published operation identity contains the source-owned
    // recipient installment key. Observe it even when attached after this guard,
    // on another payment day/account, or under renamed coverage/quote IDs.
    if (descriptor.operationClass === "cash_flow:ssa_medicare") {
      let identity: unknown;
      try { identity = JSON.parse(descriptor.id.slice("ssa-medicare:".length)); } catch { /* Unknown source identity fails below. */ }
      if (!Array.isArray(identity) || identity[0] !== "d2-quoted-benefit/v1" ||
        v2 && (!descriptor.id.startsWith("ssa-medicare:") || identity.length !== 5 ||
          !identity.slice(1, 4).every(text) || identity[4] !== descriptor.sequencingInstant.slice(0, 10)))
        fail("MEDICARE_DOUBLE_ROUTE", "SSA Medicare work requires an inspectable source-owned recipient identity");
      const installment = identity;
      if (binding.request.premiums.householdId === installment[1] &&
        months.some(m => m.personId === installment[3] && containsDate(m.period, descriptor.sequencingInstant)))
        fail("MEDICARE_DOUBLE_ROUTE", "A source-bound BANK Medicare month cannot concurrently execute an SSA Medicare participant");
    }
    for (const b of binding.confirmed) {
      if (descriptor.sequencingInstant !== at(b.obligation.effectiveAt)
        || !descriptor.resourceAccesses.some(a => a.accountId === b.bank.accountId)) continue;
      // A VS2 expense priority cannot manufacture order against another source.
      if (!boundExpense) fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Medicare and unrelated same-instant BANK work need proven source ordering");
    }
  };
  const actualBinding = (work: Parameters<NonNullable<HouseholdKernelParticipant["observe"]>>[0], input: object,
    scenarioId: Parameters<HouseholdKernelParticipant["prepare"]>[0]["scenarioId"]) => {
    if (work.operationClass !== "cash_expense_settlement") return undefined;
    const prepared = householdPreparedExpense(input, work);
    const actual = prepared?.stream;
    const booked = actual && expectedByExpense.get(actual.id);
    if (booked) {
      if (prepared?.householdId !== binding.request.premiums.householdId ||
        !matches(work, booked.b, scenarioId) || !same(actual, booked.stream))
        fail("MEDICARE_EXECUTION_BINDING_MISMATCH", "Prepared VS2 expense differs from its exact original Medicare stream");
      return booked;
    }
    if (work.primitiveInstanceId !== undefined && expectedRecurrences.has(work.primitiveInstanceId))
      fail("MEDICARE_EXECUTION_BINDING_MISMATCH", "Medicare recurrence requires its exact built-in VS2 expense occurrence");
    const source = actual?.householdExpenseSource;
    if (linked(actual?.sourceTraceRefs) || (prepared && source?.original.family === "medicare" &&
      calendarMonths.has(householdMemberMonth(prepared.householdId, source.beneficiary, work.sequencingInstant))))
      fail("MEDICARE_DUPLICATE_PART", "An unbound VS2 expense refers to this Medicare member/month inventory");
    return undefined;
  };
  const participant = Object.freeze({ id, version: v2 ? medicareBankV2 : "medicare-bank/v1",
    portableCodec: v2 ? medicareBankCodecV2 : "d2-medicare-bank/v1", economicInputs: binding,
    prepare: (context, period, opening, work = []) => {
      const dueMonths = months.filter(m => at(m.period.start) < period.end && at(m.period.endExclusive) > period.start);
      if (!dueMonths.length) return { id, operations: [] };
      if (!v2) qualify(binding);
      if (!context.baseCurrency.equals(USD) || !knownBy(binding, context.dataCutoff))
        fail("MEDICARE_SOURCE_AFTER_CUTOFF", "Source-bound Medicare execution requires USD and event/run-known sources");
      const due = (duePins.get(period.start.slice(0, 7)) ?? []).filter(({ pin }) =>
        pin.query.eventAt >= period.start && pin.query.eventAt < period.end);
      const dueGroups = new Map<string, typeof due>();
      for (const entry of due) {
        const { pin, row, source } = entry;
        requireIrmaa(pin.query.knownAt === context.dataCutoff, "Due IRMAA original differs from the run data cutoff");
        if (row.memberObligation.isPositive()) {
          requireIrmaa(source !== undefined && isDedicatedMedicareExpense(source), "Dedicated IRMAA expense authority unavailable at due execution");
        }
        const group = dueGroups.get(row.personId) ?? [];
        group.push(entry);
        dueGroups.set(row.personId, group);
      }
      // Zero totals have no VS2 occurrence. Reconcile the due member's raw
      // request with independent B/D originals before releasing coverage.
      for (const peers of dueGroups.values()) {
        const zero = peers.find(({ row }) => row.memberObligation.isZero());
        if (zero) reconcileIrmaaOriginals(dueIrmaaFacts(binding.request.irmaa, zero.row),
          peers.map(entry => entry.row), peers.map(entry => entry.pin));
      }
      const attempt = householdPreparationAttempt(opening);
      let priorMonths = attempt && attemptPremiumMonths.get(attempt);
      if (!priorMonths) {
        priorMonths = openingPremiumMonths(opening.state);
        if (attempt) attemptPremiumMonths.set(attempt, priorMonths);
      }
      if (dueMonths.some(m => priorMonths!.has(householdMemberMonth(binding.request.premiums.householdId, m.personId, m.period.start))))
        fail("MEDICARE_ALREADY_RECOGNIZED", "Opening history already contains a Medicare claim or SSA installment for this member/month");
      const boundExpenses = new Set<string>();
      for (const descriptor of work) {
        const booked = actualBinding(descriptor, opening, context.scenarioId);
        if (booked && boundExpenses.has(booked.b.expenseId))
          fail("MEDICARE_EXECUTION_BINDING_MISMATCH", "Medicare requires exactly one built-in occurrence per due expense");
        if (booked) boundExpenses.add(booked.b.expenseId);
        inspect(descriptor, booked !== undefined);
      }
      for (const b of binding.confirmed.filter(b => at(b.obligation.effectiveAt) >= period.start && at(b.obligation.effectiveAt) < period.end)) {
        const account = opening.state.accounts[b.bank.accountId];
        if (opening.state.obligations[b.obligation.claimId] ||
          opening.state.obligations[`obligation:recognition:expense:${b.expenseId}:${at(b.obligation.effectiveAt)}`])
          fail("MEDICARE_DOUBLE_ROUTE", "An existing premium claim already owns this member/Part/month");
        if (!account || account.ownerId !== (b.householdExpenseSource ? b.obligation.householdId : b.obligation.payerId) || !["checking", "savings"].includes(account.kind) || !exact(account.cash)
          || !opening.state.liabilities[b.payable.liabilityId]
          || !boundExpenses.has(b.expenseId))
          fail("MEDICARE_EXECUTION_BINDING_MISMATCH", "Original owned BANK, payable and exactly one bound VS2 occurrence required");
      }
      return { id, operations: [{ descriptor: { id: `${coveragePrefix(period.start)}:tax:${period.start}`, domain: "cash_flow", operationClass: "cash_flow:medicare_bank_coverage",
        sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
        execute: candidate => ({ ...candidate, facts: { taxDiagnostics, outputCapabilities: taxOutputCapabilities(taxDiagnostics) } }) }] };
    },
    observe: (descriptor, facts, runtime, observation) => {
      const booked = observation && actualBinding(descriptor, observation, observation.context.scenarioId);
      if (observation) inspect(descriptor, booked !== undefined);
      if (descriptor.operationClass !== "cash_expense_settlement") return runtime;
      // Both tiers expose the actual journal legs. Summary keeps their
      // canonical witnesses only for the current operation.
      const journals = facts.cash?.transactions ?? facts.summary?.evidence.witnesses.map(wire => JSON.parse(wire) as {
        id: string; type: string; date: string; traceRefs?: readonly { traceId: string }[];
        legs: readonly { type: string; posting: string; entityId?: string; traceRefs?: readonly { traceId: string }[] }[];
      }) ?? [];
      const recognition = journals.find(t => t.type === "expense_recognition");
      if (!booked && journals.some(t => linked(t.traceRefs) || t.legs.some(l => linked(l.traceRefs))))
        fail("MEDICARE_DUPLICATE_PART", "A different VS2 occurrence carries this member/month premium binding");
      if (booked) {
        const { b, stream } = booked;
        const cash = facts.cash ?? facts.summary?.cash;
        const recognized = `recognition:expense:${b.expenseId}:${descriptor.sequencingInstant}`;
        const liabilities = recognition?.legs.filter(l => l.type === "liability") ?? [];
        const requiredRefs = stream.sourceTraceRefs ?? [];
        if (!observation ||
          recognition?.id !== `tx:recognition:${recognized}` || recognition.date !== descriptor.sequencingInstant ||
          recognition.legs.length !== 2 || liabilities.length !== 1 || !("entityId" in liabilities[0]!) ||
          liabilities[0]!.entityId !== b.payable.liabilityId || liabilities[0]!.posting !== "credit" ||
          recognition.legs.some(l => !requiredRefs.every(r => l.traceRefs?.some(t => t.traceId === r.traceId))) ||
          !cash || !cash.recurringExpenseRecognized.equals(b.obligation.memberObligation)
          || !(cash.expenseCashSettlement.isZero() || cash.expenseCashSettlement.equals(b.obligation.memberObligation)))
          fail("MEDICARE_EXECUTION_BINDING_MISMATCH", "Executed expense and all-or-none payment must match source-confirmed Medicare amount");
        const operationId = `settlement:obligation:recognition:expense:${b.expenseId}:${descriptor.sequencingInstant}`;
        const proof = observation.postingProofs?.[accountingTransactionId(`tx:${operationId}`)];
        const source = b.householdExpenseSource;
        if (source && cash.expenseCashSettlement.isPositive()) {
          const r = proof?.registration;
          const witness = r?.kind === "household_domain" ? r.evidence.originals[0] : undefined;
          if (r?.kind !== "household_domain" || r.operationId !== operationId || r.personId !== b.obligation.payerId ||
            r.bankAccountId !== b.bank.accountId || r.householdId !== b.obligation.householdId ||
            r.evidence.route.publisherId !== source.bank.publisherId || r.evidence.route.sourceId !== source.bank.sourceId ||
            !witness || witness.beneficiary !== source.beneficiary || !same(witness.original, source.original) ||
            proof?.transaction.legs[0]?.type !== "liability" || proof.transaction.legs[0].entityId !== b.payable.liabilityId)
            fail("MEDICARE_EXECUTION_BINDING_MISMATCH", "Paid Medicare occurrence must retain its approved BANK, payable and economic original");
        } else if (proof !== undefined) {
          fail("MEDICARE_EXECUTION_BINDING_MISMATCH", "Unexpected household proof on legacy or unpaid Medicare occurrence");
        }
      }
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.add(participant);
  if (v2) v2Inventories.set(participant, Object.freeze([...calendarMonths]));
  return participant;
}
registerHouseholdParticipantCodec({ codec: "d2-medicare-bank/v1", restore: value => {
  const binding = value as SourceBinding;
  requireIrmaa(!Object.hasOwn(binding, "version") && !Object.hasOwn(binding, "irmaaPins"), "Legacy BANK codec refuses v2 original bindings");
  return sourceGuard(binding);
} });
registerHouseholdParticipantCodec({ codec: medicareBankCodecV2, restore: value => {
  const binding = value as SourceBinding;
  requireIrmaa(binding.version === medicareBankV2, "Medicare BANK v2 codec requires its explicit original binding");
  return sourceGuard(binding);
} });

/** Atomic admission: a rejected request returns the original immutable kernel. */
export function attachMedicareBank(input: MedicareBankInput) {
  const { kernel } = input;
  const diagnostics: { diagnosticCode: string; sourceEntityPath: string; period: EffectivePeriod;
    affectedOutput: "net_cash"; coverage: "incomplete"; missingFacts: readonly string[]; ruleSnapshotId: string | null; traceRefs: readonly string[] }[] = [];
  try {
    const raw = ordered({ request: input.request, asOf: input.asOf, confirmed: input.confirmed,
      ...(Object.hasOwn(input, "version") ? { version: input.version } : {}),
      ...(Object.hasOwn(input, "irmaaPins") ? { irmaaPins: input.irmaaPins } : {}) });
    const composed = qualify(raw), cash = kernel.cash?.input;
    if (!cash || !cash.baseCurrency.equals(USD) || cash.householdId !== input.request.premiums.householdId
      || at(input.request.premiums.period.start) < kernel.horizon.start
      || at(input.request.premiums.period.endExclusive) > kernel.horizon.periods.at(-1)!.end)
      fail("MEDICARE_KERNEL_REQUIRED", "Matching existing USD VS2 household and full-month request inside compiled horizon required");
    const participants = kernel.executable.participants ?? [];
    verifyAttachmentOriginals(raw, composed.obligations);
    const binding: SourceBinding = composed.obligations.length || participants.some(p =>
      p.id === guardId(composed, raw) && same(p.economicInputs, raw)) ? raw : { ...raw, scopedEmptyInventory: true };
    const guard = sourceGuard(binding);
    const prior = participants.find(p => p.id === guard.id);
    if (prior && !same(prior.economicInputs, guard.economicInputs))
      fail("MEDICARE_CHANGED_BINDING", "Attached raw sources, identities and route cannot change");
    const admittedMedicareStreams = new Map<string, RecurringExpenseStream>();
    const memberMonths = new Set(composed.memberMonths.map(m => memberMonth(m.personId, m.period.start)));
    const conflicts = (personId: string, date: string) => composed.memberMonths.some(m =>
      m.personId === personId && containsDate(m.period, date));
    let overlappingInventory = false;
    for (const existing of participants.filter(p => p.id.startsWith(participantPrefix) ||
      p.portableCodec === medicareBankCodecV2 || p.version === medicareBankV2)) {
      if (!ownedParticipants.has(existing))
        fail("MEDICARE_CHANGED_BINDING", "Previously attached Medicare proof must come from the immutable BANK factory");
      const old = existing.economicInputs as SourceBinding;
      const verified = qualify(old);
      if (existing.id !== guardId(verified, old) ||
        old.request.premiums.householdId !== cash.householdId)
        fail("MEDICARE_CHANGED_BINDING", "Previously attached Medicare proof must requalify to its original source-bound identity");
      if (existing !== prior && verified.memberMonths.some(m => memberMonths.has(memberMonth(m.personId, m.period.start))))
        overlappingInventory = true;
      for (const premium of old.confirmed) {
        admittedMedicareStreams.set(`${prefix}${premium.obligation.claimId}`, streamFor(premium));
      }
    }
    for (const stream of [...cash.incomes, ...cash.expenses]) {
      const keys = stream.sourceTraceRefs?.map(t => t.traceId).filter(id => id.startsWith(prefix)) ?? [];
      const boundStream = keys.length === 1 ? admittedMedicareStreams.get(keys[0]!) : undefined;
      if (keys.length && (!boundStream || !same(stream, boundStream)))
        fail("MEDICARE_DUPLICATE_PART", "Medicare marker must accompany its exact bound stream");
    }
    if (overlappingInventory)
      fail("MEDICARE_CHANGED_BINDING", "One exhaustive source binding per member and month is required");
    for (const participant of participants.filter(p => p.id === "d2_ssa_medicare")) {
      const ssa = participant.economicInputs as SsaMedicareInput;
      if (ssa.householdId === cash.householdId && (ssa.payments.some(p => conflicts(p.payable.recipientId, p.payable.paymentAt))
        || ssa.nativePayments?.some(p => conflicts(p.personId, p.eventAt))))
        fail("MEDICARE_DOUBLE_ROUTE", "Existing SSA participant already owns this member/Part/month");
    }
    const opening = kernel.executable.reconciledOpeningState;
    if (Object.values(opening.ssaMedicarePayments ?? {}).some(({ payable }) =>
      payable.householdId === cash.householdId && conflicts(payable.recipientId, payable.paymentAt)))
      fail("MEDICARE_DOUBLE_ROUTE", "Existing SSA payment already owns this member/month");
    const existingMonths = openingPremiumMonths(opening);
    if (composed.memberMonths.some(m => existingMonths.has(householdMemberMonth(cash.householdId, m.personId, m.period.start))))
      fail("MEDICARE_ALREADY_RECOGNIZED", "Existing Medicare premium claim overlaps this member/month inventory");
    let candidate = [...cash.expenses];
    const streams = binding.confirmed.map(streamFor);
    for (const b of binding.confirmed) {
      const o = b.obligation, account = opening.accounts[b.bank.accountId], liability = opening.liabilities[b.payable.liabilityId];
      if (!account || account.id !== b.bank.accountId || account.ownerId !== (b.householdExpenseSource ? o.householdId : o.payerId)
        || !["checking", "savings"].includes(account.kind) || !exact(account.cash)
        || !liability || liability.id !== b.payable.liabilityId || !exact(liability.balance))
        fail("MEDICARE_BANK_PAYABLE_REQUIRED", "Existing owned checking/savings and exact USD payable required");
      if (Object.values(opening.obligations).some(c => c.id === o.claimId
        || (c.recognizedAt >= at(o.period.start) && c.recognizedAt < at(o.period.endExclusive)
          && (c.balanceEntityId === b.payable.liabilityId || c.traceRefs?.some(t => [o.claimId, o.quoteId, `${prefix}${o.claimId}`].includes(t.traceId))))))
        fail("MEDICARE_ALREADY_RECOGNIZED", "Existing committed claim/receipt cannot authorize another recognition");
      const stream = streamFor(b), existing = candidate.find(s => s.id === stream.id);
      if (existing && same(existing, stream)) candidate = candidate.filter(s => s.id !== stream.id);
      else if (existing) fail("MEDICARE_CHANGED_BINDING", "Expense identity already has different facts");
      const equivalent = new Set<string>();
      for (const other of [...cash.incomes, ...candidate]) {
        if (other.start >= at(o.period.endExclusive) || (other.end ?? kernel.horizon.periods.at(-1)!.end) <= at(o.period.start)) continue;
        if (streams.some(s => same(s, other))) continue;
        const refs = other.sourceTraceRefs?.map(r => r.traceId) ?? [];
        if (refs.includes(calculationTraceId(`${prefix}${o.claimId}`))) fail("MEDICARE_DUPLICATE_PART", "Renamed plan/provider/quote cannot duplicate member/Part/month");
        // A previously admitted C2 stream has a source-owned, stable
        // household/member/Part/month claim marker. Distinct markers cannot
        // be the same premium, including a different member at the same date.
        // A different or renamed plan for the SAME key was rejected above.
        const distinctMedicareKeys = refs.filter(ref => ref.startsWith(prefix));
        const verifiedPriorStream = distinctMedicareKeys.length === 1
          ? admittedMedicareStreams.get(distinctMedicareKeys[0]!) : undefined;
        if (verifiedPriorStream && same(other, verifiedPriorStream)) continue;
        if (distinctMedicareKeys.length > 0)
          fail("MEDICARE_DUPLICATE_PART", "Medicare source marker must also match its original verified stream and economic amount");
        if (!("paymentAccountId" in other) && !refs.some(r => [o.coverageId, o.quoteId, o.base.source.ruleSnapshotId].includes(r))) continue;
        const proofs = input.representations.filter(r => r.operationId === o.operationId && r.streamId === other.id), proof = proofs[0];
        if (proofs.length !== 1 || !proof || proof.quoteId !== o.quoteId || !refs.includes(calculationTraceId(proof.streamSourceTraceId))
          || !qualified(proof.evidence, o.effectiveAt < input.asOf ? o.effectiveAt : input.asOf, o.period))
          fail("MEDICARE_REPRESENTATION_REQUIRED", "Every overlapping generic expense needs source-linked equivalence or distinct-obligation proof");
        if (proof.relationship === "distinct_obligation") {
          if (proof.evidence.ruleSnapshotId !== proof.streamSourceTraceId
            || refs.some(r => [o.coverageId, o.quoteId, o.base.source.ruleSnapshotId].includes(r) || r.startsWith(bindingPrefix)))
            fail("MEDICARE_DUPLICATE_PART", "Distinct obligation needs independent source lineage");
        } else if (proof.relationship === "equivalent_expense") {
          if (!("paymentAccountId" in other) || proof.streamSourceTraceId !== o.base.source.ruleSnapshotId
            || !same(proof.evidence, o.base.source)
            || !same({ ...other, id: stream.id, primitiveIds: stream.primitiveIds, sourceTraceRefs: stream.sourceTraceRefs,
              fundingPolicy: stream.fundingPolicy }, stream)
            || !same(other.fundingPolicy.orderedSources, stream.fundingPolicy.orderedSources)
            || other.fundingPolicy.allowPartial || other.fundingPolicy.insufficientFundsBehavior !== "unfunded")
            fail("MEDICARE_EQUIVALENCE_MISMATCH", "Full bounded recurrence/amount/owner/BANK/payable/priority/funding semantics must match");
          equivalent.add(other.id);
        } else fail("MEDICARE_REPRESENTATION_REQUIRED", "Known explicit representation relationship required");
      }
      if (equivalent.size > 1) fail("MEDICARE_DUPLICATE_PART", "Multiple generic equivalents are ambiguous duplicate statements");
      candidate = candidate.filter(s => !equivalent.has(s.id));
      const occupied = identities({ ...kernel.executable, participants: [], cashFlowInput: { ...cash, expenses: candidate } });
      if ([b.expenseId, ...Object.values(b.primitiveIds)].some(id => occupied.has(id)))
        fail("MEDICARE_IDENTITY_COLLISION", "Expense/primitive identity already belongs to another operation");
      candidate.push(stream);
    }
    candidate.sort((a, b) => a.id.localeCompare(b.id));
    const next = same(candidate, cash.expenses) && prior ? kernel : applyHouseholdExecutionOverlay(kernel, {
      cashFlowInput: { ...cash, expenses: candidate }, participants: prior ? participants : [...participants, guard].sort((a, b) => a.id.localeCompare(b.id)),
    });
    return Object.freeze({ kernel: next, admittedOperationIds: Object.freeze(binding.confirmed.map(b => b.obligation.operationId)),
      diagnostics: Object.freeze(diagnostics), netCashCoverage: "complete" as const, taxEffectsCoverage: "incomplete" as const });
  } catch (error) {
    diagnostics.push({ diagnosticCode: error instanceof ValidationError ? error.issues[0]!.code : "MEDICARE_BANK_NOT_ADMITTED", sourceEntityPath: "medicareBank",
      period: input.request.premiums.period, affectedOutput: "net_cash", coverage: "incomplete",
      missingFacts: [error instanceof Error ? error.message : "Valid complete source-owned Medicare request required"],
      ruleSnapshotId: input.request.premiums.coverages[0]?.quote?.source?.ruleSnapshotId ?? null,
      traceRefs: input.request.premiums.coverages.map(c => c.id) });
    return Object.freeze({ kernel, admittedOperationIds: Object.freeze([] as string[]), diagnostics: Object.freeze(diagnostics),
      netCashCoverage: "incomplete" as const, taxEffectsCoverage: "incomplete" as const });
  }
}
