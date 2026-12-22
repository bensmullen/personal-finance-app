import { ValidationError } from "../../../../diagnostics/index.js";
import { civilDate, instant, type Instant } from "../../../../time/index.js";
import { captureSourceData, immutableConfiguration, matchesCapturedSourceData } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { bindSsaOriginals, type SsaOriginalPin, type SsaOriginalProvider } from "../../retirement/benefits/ssaOriginalBinding/index.js";
import { irmaaOriginalDigest, proposeOriginalIrmaa, type IrmaaOriginals, type Original,
  type OriginalQuery, type SourcedIrmaaCandidate } from "../../health/medicare/originalBinding/index.js";
import type { SsaMedicarePaymentFacts } from "./index.js";
import type { composeMedicareObligations } from "../../health/medicare/coordination/index.js";
import { observeIrmaaLegalOriginal } from "../medicareBank/originalSources.js";

/** Change commitments only. Authentication belongs to registered source owners. */
export interface SsaMedicareOriginalSources {
  readonly mode: "ssa-medicare-originals/v1" | "ssa-medicare-originals/v2";
  readonly dataCutoff: Instant;
  readonly ssa: SsaOriginalPin;
  readonly irmaa: readonly { readonly query: OriginalQuery; readonly candidateDigest: string }[];
}
export interface SsaMedicareOriginalAdapter {
  readonly ssa: readonly SsaOriginalProvider[];
  readonly irmaa: IrmaaOriginals;
}
let adapter: SsaMedicareOriginalAdapter | undefined;
let registeredSsaPublishers: ReadonlyMap<string, readonly SsaOriginalProvider[]>;
/** Composition-root only, once per process. No default or portable provider. */
export function registerSsaMedicareOriginalSources(value: SsaMedicareOriginalAdapter): void {
  if (adapter) throw new Error("SSA_MEDICARE_ORIGINAL_ADAPTER_DUPLICATE");
  const ssa = Object.freeze(value.ssa.map(p => Object.freeze({
    publisherId: p.publisherId, readOriginals: p.readOriginals.bind(p),
  })));
  const publishers = new Map<string, SsaOriginalProvider[]>();
  for (const provider of ssa) {
    const entries = publishers.get(provider.publisherId) ?? [];
    // Two entries are enough for bindSsaOriginals to refuse ambiguity.
    if (entries.length < 2) entries.push(provider);
    publishers.set(provider.publisherId, entries);
  }
  const sources = Object.freeze({ ssa, irmaa: Object.freeze({ rules: value.irmaa.rules.bind(value.irmaa),
    enrollments: value.irmaa.enrollments.bind(value.irmaa), returns: value.irmaa.returns.bind(value.irmaa),
    determinations: value.irmaa.determinations.bind(value.irmaa), lifeEvents: value.irmaa.lifeEvents.bind(value.irmaa) }) });
  registeredSsaPublishers = publishers;
  adapter = sources;
}
const same = (a: unknown, b: unknown): boolean => canonicalSerialize(a) === canonicalSerialize(b);
function need(ok: boolean): asserts ok {
  if (!ok) throw new ValidationError({ severity: "error", code: "SSA_MEDICARE_ORIGINAL_NOT_ADMITTED",
    entityType: "ssa_medicare_payment", message: "Independent original inventories must match the exact consumed A1/C2 event and cutoff" });
}
type OriginalObservation = Pick<RunContext, "asOf" | "dataCutoff">;
export function observeSsaNonpayment(pin: SsaOriginalPin, context: OriginalObservation) {
  need(adapter !== undefined && pin.dataCutoff === context.dataCutoff.slice(0, 10));
  const sources = registeredSsaPublishers.get(pin.publisherId) ?? [];
  const result = bindSsaOriginals({ householdId: pin.householdId, horizon: pin.eventPeriod,
    knownAt: civilDate(context.asOf.slice(0, 10)), dataCutoff: pin.dataCutoff, pins: [pin] }, sources);
  need(result.originals.length === 1 && result.coverage.length === 1 && !result.coverage[0]!.diagnosticCodes.length &&
    same(result.coverage[0]!.period, pin.eventPeriod) && (result.coverage[0]!.coverage === "not_applicable" && result.installments.length === 0 ||
      result.coverage[0]!.coverage === "conditional" && result.installments.length === 1 && result.installments[0]!.grossAmount.isZero()));
  return result;
}
type Capture = <T>(key: string, read: () => T) => T;

function trackReads(sources: SsaMedicareOriginalAdapter) {
  const reads = new Map<string, { read: () => unknown; digest: string }>();
  const capture = <T>(key: string, read: () => T): T => {
    const value = immutableConfiguration(read()), digest = irmaaOriginalDigest(value);
    const prior = reads.get(key);
    need(prior === undefined || prior.digest === digest);
    reads.set(key, { read, digest });
    return value;
  };
  return { capture, finish: () => {
    need(adapter === sources);
    for (const record of reads.values()) need(irmaaOriginalDigest(record.read()) === record.digest);
  } };
}

function trackMixedAwardReads(sources: SsaMedicareOriginalAdapter) {
  const reads = new Map<string, { read: () => unknown; snapshot: unknown }>();
  const unchanged = (snapshot: unknown, fresh: unknown) =>
    matchesCapturedSourceData(snapshot, fresh) || matchesCapturedSourceData(snapshot, fresh, true);
  const capture = <T>(key: string, read: () => T): T => {
    const fresh = read(), prior = reads.get(key);
    if (prior !== undefined && matchesCapturedSourceData(prior.snapshot, fresh)) return prior.snapshot as T;
    need(prior === undefined || matchesCapturedSourceData(prior.snapshot, fresh, true));
    const snapshot = captureSourceData(fresh);
    if (prior === undefined) reads.set(key, { read, snapshot });
    return snapshot;
  };
  return { capture, finish: () => {
    need(adapter === sources);
    for (const { read, snapshot } of reads.values()) need(unchanged(snapshot, read()));
  } };
}

function reviewAward(sources: SsaMedicareOriginalAdapter, capture: Capture,
  pins: Pick<SsaMedicareOriginalSources, "ssa" | "dataCutoff">, native: boolean,
  householdId: string, eventAt: Instant, period: SsaMedicarePaymentFacts["c2"]["premiums"]["period"],
  a1: SsaMedicarePaymentFacts["a1"], award: SsaMedicarePaymentFacts["award"], observation?: OriginalObservation,
  mixed = false) {
  let recipient: unknown;
  const pinPeriod = pins.ssa.eventPeriod;
  const registered = mixed ? registeredSsaPublishers.get(pins.ssa.publisherId) ?? [] : sources.ssa;
  const providers = registered.map(p => ({ publisherId: p.publisherId, readOriginals: (query: Parameters<SsaOriginalProvider["readOriginals"]>[0]) => {
    const h = capture(`ssa:${native ? p.publisherId : ""}:${canonicalSerialize(query)}`, () => p.readOriginals(query));
    // For mixed mode the binder validates the digest of the unique original
    // for this exact period against both freshly observed replies.
    const original = h?.originals.find(o => o.originalId === pins.ssa.originalId && (!mixed ||
      o.sourceId === pins.ssa.sourceId && o.version === pins.ssa.sourceVersion &&
      o.eventPeriod.start === pinPeriod.start && o.eventPeriod.endExclusive === pinPeriod.endExclusive));
    if (original) recipient = original.recipient;
    return h;
  } }));
  const month = period;
  const knownAt = civilDate((native && pins.dataCutoff > eventAt ? pins.dataCutoff : eventAt).slice(0, 10));
  const bound = bindSsaOriginals({ householdId: householdId, knownAt,
    dataCutoff: civilDate(pins.dataCutoff.slice(0, 10)), horizon: month, pins: [pins.ssa] }, providers);
  need(a1.recipients.length === 1 && same(a1.recipients[0], recipient)
    && same(a1.horizon, month) && a1.knownAt <= pins.ssa.dataCutoff
    && bound.coverage.length === 1 && bound.coverage[0]!.coverage === "conditional"
    && bound.installments.length === 1);
  const installment = bound.installments[0]!;
  need(installment.claimId === award.claimId && installment.recipientPersonId === award.recipientPersonId
    && installment.effectiveAt === award.effectiveAt && installment.grossAmount.equals(award.grossAmount));
  const currentCutoff = native ? observation?.dataCutoff ?? pins.dataCutoff : pins.dataCutoff;
  if (currentCutoff !== pins.dataCutoff) {
    const date = civilDate(currentCutoff.slice(0, 10));
    const checkedAt = civilDate((observation!.asOf > eventAt ? observation!.asOf : eventAt).slice(0, 10));
    need(currentCutoff >= pins.dataCutoff);
    const current = bindSsaOriginals({ householdId: householdId, knownAt: checkedAt, dataCutoff: date,
      horizon: month, pins: [{ ...pins.ssa, dataCutoff: date }] }, providers);
    need(current.coverage.length === 1 && current.coverage[0]!.coverage === "conditional" &&
      current.installments.length === 1 && same(current.installments[0], installment));
  }
  return currentCutoff;
}

/** Mixed events use the existing registered SSA adapter on their actual collection date. */
export function observeMixedSsaLegalOriginals(input: {
  readonly context: Pick<RunContext, "asOf" | "dataCutoff"> & {
    readonly householdId: string; readonly eventAt: Instant;
  };
  readonly a1: SsaMedicarePaymentFacts["a1"];
  readonly award: SsaMedicarePaymentFacts["award"];
  readonly ssa: SsaOriginalPin;
  readonly irmaa: SsaMedicareOriginalSources["irmaa"];
}, observation: OriginalObservation) {
  need(adapter !== undefined && input.ssa.dataCutoff === input.context.dataCutoff.slice(0, 10));
  const { capture, finish } = trackMixedAwardReads(adapter!);
  const { householdId, eventAt, dataCutoff } = input.context;
  const cutoff = reviewAward(adapter!, capture, { ssa: input.ssa, dataCutoff }, true, householdId, eventAt,
    input.a1.horizon, input.a1, input.award, observation, true);
  const legal = input.irmaa.map(pin => observeIrmaaLegalOriginal(pin, cutoff, adapter!.irmaa));
  return { legal, verify: () => { finish(); for (const entry of legal) entry.verify(); } };
}

/** Freeze every independent read, then re-read after BOTH source and financial
 * computations. Never cache source admission across events or replay imports. */
export function reviewSsaMedicareOriginals(q: SsaMedicarePaymentFacts, cutoff?: string,
  observation?: Pick<RunContext, "asOf" | "dataCutoff">): {
  readonly composition: (value: ReturnType<typeof composeMedicareObligations>) => void;
  readonly finish: () => void;
} {
  const pins = q.originalSources;
  if (pins === undefined) return { composition: () => {}, finish: () => {} };
  const native = pins.mode === "ssa-medicare-originals/v2";
  need((native || pins.mode === "ssa-medicare-originals/v1") && adapter !== undefined);
  instant(pins.dataCutoff);
  const sources = adapter!;
  need(cutoff === undefined || pins.dataCutoff === cutoff);
  need((native || pins.dataCutoff <= q.payable.paymentAt) && pins.ssa.dataCutoff === pins.dataCutoff.slice(0, 10));
  const { capture, finish } = trackReads(sources);
  const month = q.c2.premiums.period;
  const currentCutoff = reviewAward(sources, capture, pins, native, q.payable.householdId, q.payable.paymentAt, month,
    q.a1, q.award, observation);
  need(q.award.recipientPersonId === q.payable.recipientId && q.award.grossAmount.equals(q.payable.grossPayable));
  // Only independently used originals may supply the evaluator's raw inputs.
  // Reject same-dollar substitutions of filing status, MAGI or tier.
  const docs = new Map<string, Original<unknown>>();
  const read = <T>(kind: string, query: OriginalQuery, readInventory: () => T): T => {
    const value = capture(`${kind}:${canonicalSerialize(query)}`, readInventory);
    const inv = value as { originals?: readonly Original<unknown>[] } | undefined;
    for (const doc of inv?.originals ?? []) docs.set(irmaaOriginalDigest(doc), doc);
    return value;
  };
  const observe = <T extends { readonly query: OriginalQuery; readonly complete: boolean; readonly originals: readonly Original<unknown>[] }>(
    kind: string, query: OriginalQuery, readInventory: (current: OriginalQuery) => T | undefined,
  ): T | undefined => {
    const historical = read(kind, query, () => readInventory(query));
    if (!native) return historical;
    const observed = { ...query, knownAt: currentCutoff };
    const current = currentCutoff === query.knownAt ? historical : read(kind, observed, () => readInventory(observed));
    need(current !== undefined && historical !== undefined && current.complete === true && same(current.query, observed));
    const known = current.originals.filter(doc => {
      instant(doc.publishedAt); instant(doc.knownAt);
      need(doc.publishedAt <= doc.knownAt);
      return doc.knownAt <= currentCutoff;
    });
    // A later-known revision can invalidate historical replay even though
    // the event-date evaluator correctly excludes it from the original bill.
    need(known.every(doc => doc.knownAt <= query.knownAt && doc.knownAt <= query.eventAt) &&
      irmaaOriginalDigest(known) === irmaaOriginalDigest(historical.originals.filter(doc => doc.knownAt <= query.knownAt)));
    return historical;
  };
  const originals: IrmaaOriginals = {
    rules: query => observe("rules", query, sources.irmaa.rules),
    enrollments: query => observe("enrollments", query, sources.irmaa.enrollments),
    returns: (query, year) => observe(`returns:${year}`, query, current => sources.irmaa.returns(current, year)),
    determinations: query => observe("determinations", query, sources.irmaa.determinations),
    lifeEvents: (query, claim) => observe(`life:${claim}`, query, current => sources.irmaa.lifeEvents(current, claim)),
  };
  if (native) {
    const [inventory] = q.c2.inventories;
    need(q.c2.inventories.length === 1 && inventory !== undefined);
    const elected = inventory.parts.filter(entry => entry.status === "elected");
    need(elected.every(entry => entry.part === "part_b" || entry.part === "part_d") &&
      inventory.parts.every(entry => entry.status === "elected" || entry.status === "excluded") &&
      elected.length === pins.irmaa.length && q.c2.premiums.coverages.length === elected.length &&
      q.c2.irmaa.enrollments.length === elected.length &&
      (elected.length > 0 || q.c2.irmaa.rules.length === 0 && q.c2.irmaa.histories.length === 0 && q.c2.irmaa.overrides.length === 0) &&
      (["part_b", "part_d"] as const).every(part => {
        const entries = inventory.parts.filter(entry => entry.part === part);
        const statuses = inventory.surcharges.filter(entry => entry.part === part);
        const queries = pins.irmaa.filter(pin => pin.query.part === part);
        if (entries.length !== 1 || statuses.length !== 1) return false;
        const entry = entries[0]!;
        return entry.status === "elected"
          ? statuses[0]!.status === "applicable" && queries.length === 1 && queries[0]!.query.coverageId === entry.coverageId
          : entry.status === "excluded" && statuses[0]!.status === "not_applicable" && queries.length === 0;
      }));
  } else need(pins.irmaa.length === 2 && new Set(pins.irmaa.map(p => p.query.part)).size === 2);
  const result = proposeOriginalIrmaa({ events: pins.irmaa.map(p => p.query), originals, deaths: q.c2.irmaa.deaths ?? [] });
  need(result.diagnostics.length === 0 && result.candidates.length === pins.irmaa.length);
  const consumed = <T>(candidate: SourcedIrmaaCandidate, field: string): T[] => candidate.sources.flatMap(p => {
    const value = docs.get(p.digest)?.value as Record<string, T> | undefined;
    return value && field in value ? [value[field]!] : [];
  });
  for (const pin of pins.irmaa) {
    const event = pin.query;
    need(event.householdId === q.payable.householdId && event.personId === q.payable.recipientId
      && event.eventAt === q.payable.paymentAt && event.knownAt === pins.dataCutoff && same(event.period, month));
    const c = result.candidates.find(c => c.part === event.part)!;
    need(Boolean(c) && irmaaOriginalDigest(c) === pin.candidateDigest);
    const raw = q.c2.irmaa, enrollments = raw.enrollments.filter(e => e.part === c.part);
    need(raw.taxYear === c.taxYear && same(enrollments, consumed(c, "enrollment")) && same(raw.rules, consumed(c, "rule"))
      && same(raw.histories, consumed(c, "income"))
      && same(raw.overrides ?? [], consumed<Record<string, unknown>>(c, "override").map(o =>
        ({ ...o, qualification: "verified_legal_determination" }))));
  }
  return {
    composition: value => {
      if (native) need(value.memberMonths.length === 1 && value.diagnostics.length === 0 &&
        value.obligations.length === pins.irmaa.length && value.obligations.every(row => !row.memberObligation.isNegative()));
      // Match the original producer result to each actual composed obligation,
      // including explicit zero surcharges, before any physical posting.
      for (const c of result.candidates) {
        const rows = value.obligations.filter(o => o.part === c.part);
        const row = rows[0], effective = row?.irmaa;
        need(rows.length === 1 && Boolean(row) && Boolean(effective));
        need(row!.householdId === c.householdId && row!.personId === c.personId
          && row!.coverageId === c.coverageId && row!.planId === c.planId && same(row!.period, c.period)
          && row!.surcharge.equals(c.monthlySurcharge)
          && effective!.taxYear === c.taxYear && effective!.incomeTaxYear === c.incomeTaxYear
          && effective!.legalLookbackTaxYear === c.legalLookbackTaxYear
          && effective!.determination === c.determination && effective!.tier.id === c.tierRef.tierId
          && effective!.ruleSnapshotId === c.tierRef.ruleSnapshotId);
      }
    },
    finish,
  };
}
