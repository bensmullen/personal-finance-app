import { ValidationError } from "../../../../diagnostics/index.js";
import { generatedOccurrenceKey } from "../../../../identity/index.js";
import { calculationTraceId, calculationTraceRef, freezeTraceRefs, type CalculationTraceRef } from "../../../../lineage/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import type { HouseholdBankEventContext, HouseholdEconomicOriginalReference } from "../../../../state/index.js";
import { civilDate, instant, type Instant } from "../../../../time/index.js";
import { Money } from "../../../../values/index.js";
import { captureSourceData, immutableConfiguration, matchesCapturedSourceData } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { evaluateIrmaa, type IrmaaRequest } from "../../health/medicare/index.js";
import { irmaaOriginalDigest, proposeOriginalIrmaa, type IrmaaOriginals, type Original,
  type OriginalInventory, type OriginalQuery } from "../../health/medicare/originalBinding/index.js";
import type { MedicareObligation } from "../../health/medicare/coordination/index.js";
import { qualifyHouseholdBankRoute } from "../householdBank/index.js";
import { registerHouseholdExpenseOriginalProvider, validateHouseholdExpenseOriginal, type HouseholdExpenseOriginal,
  type HouseholdExpenseSourceRef } from "../householdBank/expenses.js";
import type { ConfirmedMedicareBankPremium } from "./index.js";

export interface MedicareBankIrmaaPin {
  readonly publisherId: string;
  readonly query: OriginalQuery;
  readonly candidateDigest: string;
}
export type MedicareBankPremiumFacts = Omit<ConfirmedMedicareBankPremium, "householdExpenseSource">;
export type MedicareBankExpenseAddress = Omit<HouseholdEconomicOriginalReference, "digest">;

export const medicareBankKeyPrefix = "d2:medicare-bank-key:";
export const medicareBankBindingPrefix = "d2:medicare-bank-binding:";

// Domain input collections are sets of source facts, never execution priority.
export const orderMedicareBankFacts = <T>(value: T): T => {
  if (value === null || typeof value !== "object" || value instanceof Money) return value;
  if (Array.isArray(value)) return value.map(v => orderMedicareBankFacts(v))
    .sort((a, b) => canonicalSerialize(a).localeCompare(canonicalSerialize(b))) as T;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, orderMedicareBankFacts(v)])) as T;
};

/** The writer and native observer use the same ordered full confirmation. */
export function medicareBankStreamLineage(ordered: ConfirmedMedicareBankPremium) {
  const { obligation, bank, payable, householdExpenseSource } = ordered;
  const serialized = canonicalSerialize(ordered);
  const key = `${medicareBankKeyPrefix}${obligation.claimId}`;
  const binding = `${medicareBankBindingPrefix}${householdExpenseSource ? `sha256:${sha256(serialized)}` : serialized}`;
  const sourceTraceRefs = [...new Set([key, binding, ...obligation.traceRefs, obligation.claimId,
    bank.evidence.ruleSnapshotId, payable.evidence.ruleSnapshotId])].sort().map(s => calculationTraceRef(calculationTraceId(s)));
  return { key, binding, sourceTraceRefs };
}
export interface MedicareBankIrmaaExpenseOriginal {
  readonly original: HouseholdExpenseOriginal;
  readonly pin: MedicareBankIrmaaPin;
  readonly confirmation: MedicareBankPremiumFacts;
  /** Other elected B/D for this beneficiary/month, for the evaluator's peer
   * enrollment lineage. Source-owned and read-only, never added to paid proof. */
  readonly peerPins: readonly MedicareBankIrmaaPin[];
}
export interface MedicareBankIrmaaExpensePublisher {
  readonly publisherId: string;
  readonly readOriginal: (reference: HouseholdEconomicOriginalReference,
    context: HouseholdBankEventContext) => MedicareBankIrmaaExpenseOriginal | undefined;
}

export interface MedicareBankNonIrmaaExpenseOriginal {
  readonly version: "medicare-bank-non-irmaa-expense-original/v1";
  readonly original: HouseholdExpenseOriginal;
  readonly confirmation: MedicareBankPremiumFacts;
}
export interface MedicareBankNonIrmaaExpensePublisher {
  readonly publisherId: string;
  readonly readOriginal: (reference: HouseholdEconomicOriginalReference,
    context: HouseholdBankEventContext) => MedicareBankNonIrmaaExpenseOriginal | undefined;
}

const legalPublishers = new Map<string, IrmaaOriginals>();
const expensePublishers = new Map<string, MedicareBankIrmaaExpensePublisher["readOriginal"]>();
const nonIrmaaPublishers = new Map<string, MedicareBankNonIrmaaExpensePublisher["readOriginal"]>();
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const same = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
const token = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const validPart = (part: string) => part === "part_b" || part === "part_d";
const snapshot = <T>(value: T): T => {
  if (value === null || typeof value !== "object" || value instanceof Money) return value;
  if (Array.isArray(value)) return Object.freeze(value.map(snapshot)) as T;
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, field]) => [key, snapshot(field)]))) as T;
};

export function requireIrmaa(ok: boolean, message: string): asserts ok {
  if (!ok) throw new ValidationError({ severity: "error", code: "MEDICARE_IRMAA_ORIGINAL_NOT_ADMITTED",
    message, entityType: "medicare_bank" });
}

export function registerMedicareBankIrmaaOriginals(publisherId: string, originals: IrmaaOriginals): void {
  requireIrmaa(token(publisherId) && !legalPublishers.has(publisherId), "Duplicate or invalid IRMAA legal publisher");
  legalPublishers.set(publisherId, Object.freeze({ rules: originals.rules.bind(originals),
    enrollments: originals.enrollments.bind(originals), returns: originals.returns.bind(originals),
    determinations: originals.determinations.bind(originals), lifeEvents: originals.lifeEvents.bind(originals) }));
}

/** Consistency commitment. The registered ports supply authentication. */
export function medicareBankIrmaaExpenseDigest(address: MedicareBankExpenseAddress, pin: MedicareBankIrmaaPin,
  confirmation: MedicareBankPremiumFacts, peerPins: readonly MedicareBankIrmaaPin[] = []): string {
  return sha256(canonicalSerialize(["medicare-bank/irmaa-expense-original/v1",
    address.family, address.publisherId, address.sourceId, address.revisionId, pin,
    irmaaOriginalDigest(confirmation), irmaaOriginalDigest(peerPins)]));
}

export const irmaaPinKey = ({ personId, part, period }: Pick<MedicareObligation, "personId" | "part" | "period">): string =>
  JSON.stringify([personId, part, period.start]);

export function validateIrmaaPin(pin: MedicareBankIrmaaPin, row?: MedicareObligation): void {
  requireIrmaa(token(pin.publisherId) && same(pin, { publisherId: pin.publisherId,
    candidateDigest: pin.candidateDigest, query: pin.query }), "Expected compact original pin");
  validateIrmaaQuery(pin, row);
}

function validateIrmaaQuery(pin: Pick<MedicareBankIrmaaPin, "query" | "candidateDigest">, row?: MedicareObligation): void {
  const { query } = pin;
  const { householdId, personId, birthDate, coverageId, part, premiumTaxYear, period, eventAt, knownAt } = query;
  const { start, endExclusive } = period;
  const year = Number(start.slice(0, 4)), month = Number(start.slice(5, 7));
  const next = month === 12 ? `${year + 1}-01-01` : `${start.slice(0, 4)}-${String(month + 1).padStart(2, "0")}-01`;
  [birthDate, start, endExclusive].forEach(civilDate);
  [eventAt, knownAt].forEach(instant);
  requireIrmaa(digestPattern.test(pin.candidateDigest) &&
    [householdId, personId, coverageId].every(token) && validPart(part) && premiumTaxYear === year &&
    start.endsWith("-01") && endExclusive === next && birthDate <= eventAt.slice(0, 10) &&
    eventAt.slice(0, 10) >= start && eventAt.slice(0, 10) < endExclusive &&
    same(query, { householdId, personId, birthDate, coverageId, part, premiumTaxYear, period: { start, endExclusive }, eventAt, knownAt }),
    "Expected compact original pin and exact whole-month historical query");
  if (row) requireIrmaa(row.irmaa !== null && householdId === row.householdId && personId === row.personId &&
    coverageId === row.coverageId && part === row.part && premiumTaxYear === row.irmaa.taxYear &&
    same(period, row.period) && eventAt === instant(`${row.effectiveAt}T00:00:00.000Z`),
    "IRMAA pin differs from the composed premium obligation");
}

/** An observation owns snapshots and rereads only the inventories it used. */
export function readMedicareBankIrmaa(pin: MedicareBankIrmaaPin, cutoff: Instant) {
  const { facts, verify } = observeMedicareBankIrmaa(pin, cutoff);
  return { ...facts, verify };
}

export function observeMedicareBankIrmaa(pin: MedicareBankIrmaaPin, cutoff: Instant) {
  validateIrmaaPin(pin);
  return observeIrmaaLegalOriginal(pin, cutoff, legalPublishers.get(pin.publisherId));
}

export interface MedicareBankIrmaaObservation {
  readonly pin: MedicareBankIrmaaPin;
  readonly observed: ReturnType<typeof observeMedicareBankIrmaa>;
}

/** Shared legal observer. Event authority supplies its registered reader. */
export function observeIrmaaLegalOriginal(pin: Pick<MedicareBankIrmaaPin, "query" | "candidateDigest">,
  cutoff: Instant, provider: IrmaaOriginals | undefined) {
  validateIrmaaQuery(pin);
  instant(cutoff);
  const { query } = pin;
  requireIrmaa(provider !== undefined && cutoff >= query.knownAt, "IRMAA legal publisher or historical cutoff unavailable");
  const docs = new Map<string, Original<unknown>>();
  const checks = new Map<string, { read: () => unknown; inventory: OriginalInventory<unknown> }>();
  const unchanged = (captured: unknown, fresh: unknown) =>
    matchesCapturedSourceData(captured, fresh) || matchesCapturedSourceData(captured, fresh, true);
  const capture = <T>(kind: string, requested: OriginalQuery,
    read: (query: OriginalQuery) => OriginalInventory<T> | undefined) => {
    const fresh = read(requested);
    const key = canonicalSerialize([kind, requested]);
    const prior = checks.get(key);
    if (prior !== undefined) {
      requireIrmaa(unchanged(prior.inventory, fresh), "IRMAA inventory changed during qualification");
      return { inventory: prior.inventory as OriginalInventory<T>, initial: false };
    }
    const inv = captureSourceData(fresh);
    requireIrmaa(inv !== undefined && inv.complete === true && matchesCapturedSourceData(inv.query, requested),
      "Complete and exact IRMAA original inventory required");
    requireIrmaa(new Set(inv.originals.map(doc => doc.claimId)).size === inv.originals.length &&
      inv.originals.every(doc => [doc.sourceId, doc.version, doc.claimId, doc.publication].every(token) &&
        ["CMS", "SSA", "IRS"].includes(doc.issuer) && doc.supersedes.every(token) &&
        new Set(doc.supersedes).size === doc.supersedes.length && !doc.supersedes.includes(doc.claimId)),
      "IRMAA original inventory has invalid revision or issuer identities");
    checks.set(key, { inventory: inv, read: () => read(requested) });
    return { inventory: inv, initial: true };
  };
  const known = (inv: OriginalInventory<unknown>, at: Instant) => inv.originals.filter(doc => {
    instant(doc.publishedAt); instant(doc.knownAt);
    requireIrmaa(doc.publishedAt <= doc.knownAt, "Invalid IRMAA original chronology");
    return doc.knownAt <= at;
  });
  const observe = <T>(kind: string, historicalQuery: OriginalQuery,
    read: (requested: OriginalQuery) => OriginalInventory<T> | undefined): OriginalInventory<T> => {
    const { inventory: historical, initial } = capture(kind, historicalQuery, read);
    if (cutoff > historicalQuery.knownAt) {
      const { inventory: current } = capture(kind, Object.freeze({ ...historicalQuery, knownAt: cutoff }), read);
      // Repeat reads have already matched their exact per-query captures.
      if (initial) requireIrmaa(unchanged(known(historical, historicalQuery.knownAt), known(current, cutoff)),
        "Known IRMAA original inventory amended or withdrawn at current cutoff");
    }
    if (initial) for (const doc of historical.originals) docs.set(irmaaOriginalDigest(doc), doc);
    return historical;
  };
  const originals: IrmaaOriginals = {
    rules: q => observe("rules", q, provider.rules),
    enrollments: q => observe("enrollments", q, provider.enrollments),
    determinations: q => observe("determinations", q, provider.determinations),
    returns: (q, year) => observe(`returns:${year}`, q, observed => provider.returns(observed, year)),
    lifeEvents: (q, claim) => observe(`life-event:${claim}`, q, observed => provider.lifeEvents(observed, claim)),
  };
  const proposed = proposeOriginalIrmaa({ events: [query], originals, deaths: [] });
  const [candidate] = proposed.candidates;
  requireIrmaa(proposed.diagnostics.length === 0 && candidate !== undefined &&
    irmaaOriginalDigest(candidate) === pin.candidateDigest, "IRMAA candidate or legal original inventory changed");
  const consumed = <T>(field: string): T[] => candidate.sources.flatMap(({ digest }) => {
    const value = docs.get(digest)?.value as Record<string, T> | undefined;
    requireIrmaa(value !== undefined, "IRMAA candidate did not resolve to an observed original");
    return Object.hasOwn(value, field) ? [value[field]!] : [];
  });
  const facts = {
    enrollments: consumed<IrmaaRequest["enrollments"][number]>("enrollment"),
    rules: consumed<IrmaaRequest["rules"][number]>("rule"),
    histories: consumed<IrmaaRequest["histories"][number]>("income"),
    overrides: consumed<IrmaaRequest["overrides"][number]>("override").map(override =>
      ({ ...override, qualification: "verified_legal_determination" as const })),
  };
  return { facts, sources: candidate.sources, verify: () => {
    for (const { read, inventory } of checks.values())
      requireIrmaa(unchanged(inventory, read()), "IRMAA original inventory changed after reconciliation");
  } };
}

export type ConsumedIrmaaFacts = Pick<IrmaaRequest, "enrollments" | "rules" | "histories" | "overrides">;
export function requireIrmaaCandidate(row: MedicareObligation, query: OriginalQuery, facts: ConsumedIrmaaFacts): void {
  const result = evaluateIrmaa({ ...facts, householdId: query.householdId, personIds: [query.personId],
    period: query.period, taxYear: query.premiumTaxYear, deaths: [] });
  const candidate = result.candidates.find(c => c.part === query.part);
  requireIrmaa(result.surchargeCoverage === "complete" && candidate !== undefined && row.irmaa !== null &&
    irmaaOriginalDigest(candidate) === irmaaOriginalDigest(row.irmaa) && candidate.monthlySurcharge.equals(row.surcharge) &&
    row.memberBase.plus(row.surcharge).equals(row.memberObligation), "Original legal facts differ from the exact composed IRMAA");
}

export const isDedicatedMedicareExpense = (source: HouseholdExpenseSourceRef): boolean =>
  source.original.family === "medicare" && expensePublishers.has(source.original.publisherId);

export function requireIrmaaExpenseAddress(b: ConfirmedMedicareBankPremium, pin: MedicareBankIrmaaPin,
  peerPins: readonly MedicareBankIrmaaPin[]): void {
  const { householdExpenseSource: source, ...facts } = b;
  requireIrmaa(source !== undefined && source.version === "household-expense-source/v1" &&
    source.original.version === "household-economic-original/v1" && source.original.family === "medicare" &&
    source.beneficiary === pin.query.personId &&
    [source.original.publisherId, source.original.sourceId, source.original.revisionId,
      source.bank.publisherId, source.bank.sourceId].every(token) &&
    medicareBankIrmaaExpenseDigest(source.original, pin, facts, peerPins) === source.original.digest,
    "Positive IRMAA premium requires a pinned native household expense original");
  const { version, original, bank, beneficiary } = source;
  const { version: originalVersion, family, publisherId, sourceId, revisionId, digest } = original;
  requireIrmaa(same(source, { version, beneficiary, bank: { publisherId: bank.publisherId, sourceId: bank.sourceId },
    original: { version: originalVersion, family, publisherId, sourceId, revisionId, digest } }),
    "IRMAA expense source must be an exact compact original address");
}

function validateIrmaaExpense(published: MedicareBankIrmaaExpenseOriginal,
  reference: HouseholdEconomicOriginalReference, publisherId: string): void {
  const { pin, confirmation, peerPins } = published;
  const { obligation: row } = confirmation;
  validateIrmaaPin(pin, row);
  const query = pin.query;
  requireIrmaa(reference.family === "medicare" && reference.publisherId === publisherId &&
    !Object.hasOwn(confirmation, "householdExpenseSource") &&
    medicareBankIrmaaExpenseDigest(reference, pin, confirmation, peerPins) === reference.digest,
    "Expense authority digest differs from independent legal pin and confirmation");
  const peers = row.base.medicare?.elected.filter(part => validPart(part) && part !== row.part) ?? [];
  requireIrmaa(peerPins.length === peers.length && peerPins.every(({ query: peer }) =>
    peers.includes(peer.part) && peer.householdId === query.householdId && peer.personId === query.personId &&
    peer.birthDate === query.birthDate && peer.premiumTaxYear === query.premiumTaxYear &&
    peer.knownAt === query.knownAt && same(peer.period, query.period)), "Incomplete or foreign peer enrollment originals");
}

function validateExpenseIdentity(original: HouseholdExpenseOriginal, confirmation: MedicareBankPremiumFacts,
  reference: HouseholdEconomicOriginalReference, context: HouseholdBankEventContext): void {
  const { obligation: row, bank, payable, expenseId } = confirmation;
  const eventAt = instant(`${row.effectiveAt}T00:00:00.000Z`);
  const [expense, recognitionPayable] = original.recognition.legs;
  const [settlementPayable, cash] = original.settlement.legs;
  const claimId = `obligation:recognition:expense:${expenseId}:${eventAt}`;
  requireIrmaa(context.householdId === row.householdId && context.personId === row.payerId &&
    context.eventAt === eventAt && context.bankAccountId === bank.accountId && context.direction === "debit" &&
    context.eventId === `settlement:${claimId}` && original.claimId === claimId &&
    original.recognition.id === `tx:recognition:recognition:expense:${expenseId}:${eventAt}` &&
    original.settlement.id === `tx:${context.eventId}` && same(original.witness.original, reference) &&
    same(original.context, context) && original.expenseId === expenseId &&
    original.period.start === instant(`${row.period.start}T00:00:00.000Z`) &&
    original.period.end === instant(`${row.period.endExclusive}T00:00:00.000Z`) &&
    original.witness.beneficiary === row.personId && original.witness.payer.kind === "person" &&
    original.witness.payer.id === row.payerId && expense?.amount.equals(row.memberObligation) === true &&
    recognitionPayable?.type === "liability" && recognitionPayable.entityId === payable.liabilityId &&
    settlementPayable?.type === "liability" && settlementPayable.entityId === payable.liabilityId &&
    cash?.type === "cash" && cash.accountId === bank.accountId,
    "Independent expense journal differs from its legal obligation, payer, payable or BANK");
}

export function registerMedicareBankIrmaaExpensePublisher(publisher: MedicareBankIrmaaExpensePublisher): void {
  const { publisherId } = publisher;
  const read = publisher.readOriginal.bind(publisher);
  registerHouseholdExpenseOriginalProvider({ family: "medicare", publisherId, requiresPaidExpenseBinding: true,
    readOriginal: (reference, context) => {
      const published = snapshot(read(reference, context));
      if (!published) return undefined;
      const { pin, original, confirmation, peerPins } = published;
      validateIrmaaExpense(published, reference, publisherId);
      validateExpenseIdentity(original, confirmation, reference, context);
      const admitted = [pin, ...peerPins].map(p => readMedicareBankIrmaa(p, context.dataCutoff));
      const facts = admitted[0]!;
      requireIrmaaCandidate(confirmation.obligation, pin.query, { ...facts, enrollments: admitted.flatMap(p => p.enrollments) });
      for (const entry of admitted) entry.verify();
      return original;
    },
  });
  expensePublishers.set(publisherId, read);
}

export function medicareBankNonIrmaaExpenseDigest(address: MedicareBankExpenseAddress,
  confirmation: MedicareBankPremiumFacts): string {
  const { version, family, publisherId, sourceId, revisionId } = address;
  return sha256(canonicalSerialize(["medicare-bank/non-irmaa-expense-original/v1",
    version, family, publisherId, sourceId, revisionId, canonicalSerialize(confirmation)]));
}

function validateNonIrmaaExpense(published: MedicareBankNonIrmaaExpenseOriginal,
  reference: HouseholdEconomicOriginalReference, publisherId: string): void {
  const { version, confirmation, original } = published;
  const { obligation: row, expenseId, primitiveIds, settlementPriority, bank, payable } = confirmation;
  requireIrmaa(version === "medicare-bank-non-irmaa-expense-original/v1" &&
    same(published, { version, confirmation, original }) &&
    same(confirmation, { obligation: row, expenseId, primitiveIds, settlementPriority, bank, payable }) &&
    reference.family === "medicare" && reference.publisherId === publisherId &&
    ["part_a", "advantage", "medigap", "supplement"].includes(row.part) &&
    row.irmaa === null && row.surcharge.isZero() && row.intendedRoute.kind === "aftertax_bank" &&
    row.intendedRoute.sourceAccountId === bank.accountId && bank.classification === "BANK" &&
    bank.householdId === row.householdId && bank.payerId === row.payerId &&
    payable.householdId === row.householdId && payable.payerId === row.payerId && payable.part === row.part &&
    payable.personId === row.personId && payable.coverageId === row.coverageId && payable.quoteId === row.quoteId &&
    payable.recipientId === row.recipientId && same(payable.period, row.period) &&
    !Object.hasOwn(confirmation, "householdExpenseSource") &&
    medicareBankNonIrmaaExpenseDigest(reference, confirmation) === reference.digest,
    "Exact independently authored non-IRMAA Medicare expense required");
}

export function registerMedicareBankNonIrmaaExpensePublisher(publisher: MedicareBankNonIrmaaExpensePublisher): void {
  const { publisherId } = publisher;
  const read = publisher.readOriginal.bind(publisher);
  registerHouseholdExpenseOriginalProvider({ family: "medicare", publisherId, requiresPaidExpenseBinding: true,
    readOriginal: (reference, context) => {
      const published = immutableConfiguration(read(reference, context));
      if (!published) return undefined;
      validateNonIrmaaExpense(published, reference, publisherId);
      validateExpenseIdentity(published.original, published.confirmation, reference, context);
      return published.original;
    },
  });
  nonIrmaaPublishers.set(publisherId, read);
}

const traceIds = (ids: unknown): boolean => Array.isArray(ids) && Array.from(ids).every(token);
const normalizedTraces = (refs: readonly CalculationTraceRef[] | undefined): refs is readonly CalculationTraceRef[] =>
  Array.isArray(refs) && Array.from(refs).every((ref: CalculationTraceRef) =>
    ref !== null && typeof ref === "object" && token(ref.traceId) &&
    Object.keys(ref).every(key => key === "traceId" ||
      (key === "ruleIds" || key === "assumptionIds" || key === "eventIds") && traceIds(ref[key]))) &&
  same(refs, freezeTraceRefs(refs));

/** Read a registered expected occurrence, without using either journal as paid evidence. */
export function observeNativeMixedBankEvent(input: {
  readonly context: HouseholdBankEventContext;
  readonly scenarioId: RunContext["scenarioId"];
  readonly expenseId: ConfirmedMedicareBankPremium["expenseId"];
  readonly source: HouseholdExpenseSourceRef;
  readonly legal: readonly MedicareBankIrmaaObservation[];
  readonly expected: MedicareObligation;
}, observation: Pick<RunContext, "asOf" | "dataCutoff">) {
  const { context, scenarioId, expenseId, source, legal, expected } = input;
  const { original: reference, bank } = source;
  const selected = legal.find(({ pin }) => irmaaPinKey(pin.query) === irmaaPinKey(expected));
  const pin = selected?.pin;
  const peers = legal.filter(entry => entry !== selected).map(entry => entry.pin);
  const { publisherId } = reference;
  const readIrmaa = expensePublishers.get(publisherId);
  const readNonIrmaa = nonIrmaaPublishers.get(publisherId);
  const observe = (requested: HouseholdBankEventContext) => {
    if (validPart(expected.part)) {
      const published = immutableConfiguration(readIrmaa?.(reference, requested));
      requireIrmaa(published !== undefined && pin !== undefined, "B/D expense publisher or Part pin unavailable");
      validateIrmaaExpense(published, reference, publisherId);
      requireIrmaa(same(published.pin, pin) && irmaaOriginalDigest(published.peerPins) === irmaaOriginalDigest(peers),
        "Expense legal pin set differs from the complete independent household month");
      return published;
    }
    const published = immutableConfiguration(readNonIrmaa?.(reference, requested));
    requireIrmaa(published !== undefined, "Opt-in non-IRMAA Medicare expense publisher required");
    validateNonIrmaaExpense(published, reference, publisherId);
    return published;
  };
  const historical = observe(context);
  if (selected !== undefined) {
    requireIrmaaCandidate(historical.confirmation.obligation, selected.pin.query, {
      ...selected.observed.facts, enrollments: legal.flatMap(entry => entry.observed.facts.enrollments),
    });
  }
  const qualify = (published: typeof historical, requested: HouseholdBankEventContext) => {
    const { original, confirmation } = published;
    validateExpenseIdentity(original, confirmation, reference, requested);
    validateHouseholdExpenseOriginal(original, reference, requested);
    const occurrence = generatedOccurrenceKey({ scenarioId, primitiveInstanceId: confirmation.primitiveIds.recurrence,
      scheduledAt: requested.eventAt, semanticEffectType: "expense-recognition", economicTargetId: confirmation.expenseId });
    requireIrmaa(original.expenseId === expenseId && original.occurrenceId === occurrence &&
      original.witness.beneficiary === source.beneficiary && source.beneficiary === expected.personId,
    "Expected expense occurrence, scenario or beneficiary differs from the event address");
    const { recognition, settlement } = original;
    const lineage = medicareBankStreamLineage(orderMedicareBankFacts({ ...confirmation, householdExpenseSource: source }));
    const expenseTraces = new Set(["base", "inflation-assumption", "inflation-index:0", "inflation-linked", "recurrence"]
      .map(suffix => `vs2:expense:${expenseId}:${suffix}`));
    const traces = recognition.traceRefs;
    const matches = (refs: typeof traces) => normalizedTraces(refs) && same(refs, traces);
    requireIrmaa(normalizedTraces(traces) && matches(settlement.traceRefs) &&
      [...recognition.legs, ...settlement.legs].every(leg => matches(leg.traceRefs)),
    "Expected journals and legs must agree on normalized calculation lineage");
    const identities = new Set<string>(traces.map(ref => ref.traceId));
    requireIrmaa(
      lineage.sourceTraceRefs.every(ref => identities.has(ref.traceId)) &&
      [...expenseTraces].every(id => identities.has(id)) &&
      traces.every(({ traceId }) =>
        (!traceId.startsWith(medicareBankKeyPrefix) || traceId === lineage.key) &&
        (!traceId.startsWith(medicareBankBindingPrefix) || traceId === lineage.binding) &&
        (!traceId.startsWith("vs2:expense:") || expenseTraces.has(traceId))),
    "Expected journals must carry the exact BANK writer and VS2 expense trace identities");
    return qualifyHouseholdBankRoute(bank.publisherId, bank.sourceId, requested);
  };
  const bankRoute = qualify(historical, context);
  const current = immutableConfiguration({ ...context, ...observation });
  const changed = !same(current, context);
  const observed = changed ? observe(current) : historical;
  const normalize = (published: typeof historical) => ({ ...published, original: { ...published.original,
    checkedAt: context.asOf, completeThrough: context.dataCutoff, context: { ...published.original.context,
      asOf: context.asOf, dataCutoff: context.dataCutoff } } });
  const commitment = (published: typeof historical) => irmaaOriginalDigest({
    domain: "medicare-native-bank-expense/v1", orderedDocument: canonicalSerialize(published),
  });
  const expenseDigest = commitment(historical);
  const observedDigest = changed ? commitment(observed) : expenseDigest;
  requireIrmaa(!changed || same(qualify(observed, current), bankRoute) && commitment(normalize(observed)) === expenseDigest,
    "Expense original or debit permission changed at the later observation");
  const verify = () => {
    const check = (requested: HouseholdBankEventContext, digest: string) => {
      const fresh = observe(requested);
      requireIrmaa(commitment(fresh) === digest && same(qualify(fresh, requested), bankRoute),
        "Expense original or BANK permission changed during observation");
    };
    check(context, expenseDigest);
    if (changed) check(current, observedDigest);
  };
  return { confirmation: { ...historical.confirmation, householdExpenseSource: source },
    expectedExpense: historical.original, expenseDigest, bankRoute, verify };
}
