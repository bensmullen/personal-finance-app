import { ValidationError } from "../../../../diagnostics/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import type { HouseholdBankEventContext, HouseholdEconomicOriginalReference } from "../../../../state/index.js";
import { civilDate, instant, type Instant } from "../../../../time/index.js";
import { Money } from "../../../../values/index.js";
import { canonicalSerialize } from "../../../run.js";
import { evaluateIrmaa, type IrmaaRequest } from "../../health/medicare/index.js";
import { irmaaOriginalDigest, proposeOriginalIrmaa, type IrmaaOriginals, type Original,
  type OriginalInventory, type OriginalQuery } from "../../health/medicare/originalBinding/index.js";
import type { MedicareObligation } from "../../health/medicare/coordination/index.js";
import { registerHouseholdExpenseOriginalProvider, type HouseholdExpenseOriginal,
  type HouseholdExpenseSourceRef } from "../householdBank/expenses.js";
import type { ConfirmedMedicareBankPremium } from "./index.js";

export interface MedicareBankIrmaaPin {
  readonly publisherId: string;
  readonly query: OriginalQuery;
  readonly candidateDigest: string;
}
export type MedicareBankPremiumFacts = Omit<ConfirmedMedicareBankPremium, "householdExpenseSource">;
export type MedicareBankExpenseAddress = Omit<HouseholdEconomicOriginalReference, "digest">;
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

const legalPublishers = new Map<string, IrmaaOriginals>();
const expensePublishers = new Set<string>();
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
  const { query } = pin;
  const { householdId, personId, birthDate, coverageId, part, premiumTaxYear, period, eventAt, knownAt } = query;
  const { start, endExclusive } = period;
  const year = Number(start.slice(0, 4)), month = Number(start.slice(5, 7));
  const next = month === 12 ? `${year + 1}-01-01` : `${start.slice(0, 4)}-${String(month + 1).padStart(2, "0")}-01`;
  [birthDate, start, endExclusive].forEach(civilDate);
  [eventAt, knownAt].forEach(instant);
  requireIrmaa(token(pin.publisherId) && digestPattern.test(pin.candidateDigest) &&
    [householdId, personId, coverageId].every(token) && validPart(part) && premiumTaxYear === year &&
    start.endsWith("-01") && endExclusive === next && birthDate <= eventAt.slice(0, 10) &&
    eventAt.slice(0, 10) >= start && eventAt.slice(0, 10) < endExclusive &&
    same(pin, { publisherId: pin.publisherId, candidateDigest: pin.candidateDigest,
      query: { householdId, personId, birthDate, coverageId, part, premiumTaxYear, period: { start, endExclusive }, eventAt, knownAt } }),
    "Expected compact original pin and exact whole-month historical query");
  if (row) requireIrmaa(row.irmaa !== null && householdId === row.householdId && personId === row.personId &&
    coverageId === row.coverageId && part === row.part && premiumTaxYear === row.irmaa.taxYear &&
    same(period, row.period) && eventAt === instant(`${row.effectiveAt}T00:00:00.000Z`),
    "IRMAA pin differs from the composed premium obligation");
}

/** An observation owns snapshots and rereads only the inventories it used. */
export function readMedicareBankIrmaa(pin: MedicareBankIrmaaPin, cutoff: Instant) {
  validateIrmaaPin(pin);
  instant(cutoff);
  const { query } = pin, provider = legalPublishers.get(pin.publisherId);
  requireIrmaa(provider !== undefined && cutoff >= query.knownAt, "IRMAA legal publisher or historical cutoff unavailable");
  const docs = new Map<string, Original<unknown>>();
  const checks = new Map<string, { read: () => unknown; digest: string }>();
  const capture = <T>(kind: string, requested: OriginalQuery,
    read: (query: OriginalQuery) => OriginalInventory<T> | undefined): OriginalInventory<T> => {
    const inv = snapshot(read(requested));
    requireIrmaa(inv !== undefined && inv.complete === true && same(inv.query, requested),
      "Complete and exact IRMAA original inventory required");
    requireIrmaa(new Set(inv.originals.map(doc => doc.claimId)).size === inv.originals.length &&
      inv.originals.every(doc => [doc.sourceId, doc.version, doc.claimId, doc.publication].every(token) &&
        ["CMS", "SSA", "IRS"].includes(doc.issuer) && doc.supersedes.every(token) &&
        new Set(doc.supersedes).size === doc.supersedes.length && !doc.supersedes.includes(doc.claimId)),
      "IRMAA original inventory has invalid revision or issuer identities");
    const digest = irmaaOriginalDigest(inv), key = canonicalSerialize([kind, requested]);
    const prior = checks.get(key);
    requireIrmaa(prior === undefined || prior.digest === digest, "IRMAA inventory changed during qualification");
    if (!prior) checks.set(key, { digest, read: () => read(requested) });
    return inv;
  };
  const known = (inv: OriginalInventory<unknown>, at: Instant) => inv.originals.filter(doc => {
    instant(doc.publishedAt); instant(doc.knownAt);
    requireIrmaa(doc.publishedAt <= doc.knownAt, "Invalid IRMAA original chronology");
    return doc.knownAt <= at;
  });
  const observe = <T>(kind: string, historicalQuery: OriginalQuery,
    read: (requested: OriginalQuery) => OriginalInventory<T> | undefined): OriginalInventory<T> => {
    const historical = capture(kind, historicalQuery, read);
    if (cutoff > historicalQuery.knownAt) {
      const current = capture(kind, Object.freeze({ ...historicalQuery, knownAt: cutoff }), read);
      requireIrmaa(irmaaOriginalDigest(known(current, cutoff)) ===
        irmaaOriginalDigest(known(historical, historicalQuery.knownAt)),
      "Known IRMAA original inventory amended or withdrawn at current cutoff");
    }
    for (const doc of historical.originals) docs.set(irmaaOriginalDigest(doc), doc);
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
  return { ...facts, verify: () => {
    for (const { read, digest } of checks.values())
      requireIrmaa(irmaaOriginalDigest(read()) === digest, "IRMAA original inventory changed after reconciliation");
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

export function registerMedicareBankIrmaaExpensePublisher(publisher: MedicareBankIrmaaExpensePublisher): void {
  const { publisherId } = publisher;
  const read = publisher.readOriginal.bind(publisher);
  registerHouseholdExpenseOriginalProvider({ family: "medicare", publisherId, requiresPaidExpenseBinding: true,
    readOriginal: (reference, context) => {
      const published = snapshot(read(reference, context));
      if (!published) return undefined;
      const { pin, original, confirmation, peerPins } = published;
      const { obligation: row, bank, payable, expenseId } = confirmation;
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
      const [expense, recognitionPayable] = original.recognition.legs;
      const [settlementPayable, cash] = original.settlement.legs;
      const claimId = `obligation:recognition:expense:${expenseId}:${query.eventAt}`;
      requireIrmaa(context.householdId === row.householdId && context.personId === row.payerId &&
        context.eventAt === query.eventAt && context.bankAccountId === bank.accountId && context.direction === "debit" &&
        context.eventId === `settlement:${claimId}` && original.claimId === claimId &&
        original.recognition.id === `tx:recognition:recognition:expense:${expenseId}:${query.eventAt}` &&
        original.settlement.id === `tx:${context.eventId}` && same(original.witness.original, reference) &&
        same(original.context, context) && original.expenseId === expenseId &&
        original.period.start === instant(`${query.period.start}T00:00:00.000Z`) &&
        original.period.end === instant(`${query.period.endExclusive}T00:00:00.000Z`) &&
        original.witness.beneficiary === row.personId && original.witness.payer.kind === "person" &&
        original.witness.payer.id === row.payerId && expense?.amount.equals(row.memberObligation) === true &&
        recognitionPayable?.type === "liability" && recognitionPayable.entityId === payable.liabilityId &&
        settlementPayable?.type === "liability" && settlementPayable.entityId === payable.liabilityId &&
        cash?.type === "cash" && cash.accountId === bank.accountId,
        "Independent expense journal differs from its legal obligation, payer, payable or BANK");
      const admitted = [pin, ...peerPins].map(p => readMedicareBankIrmaa(p, context.dataCutoff));
      const facts = admitted[0]!;
      requireIrmaaCandidate(row, query, { ...facts, enrollments: admitted.flatMap(p => p.enrollments) });
      for (const entry of admitted) entry.verify();
      return original;
    },
  });
  expensePublishers.add(publisherId);
}
