import { ValidationError } from "../../../../diagnostics/index.js";
import { registerMedicareRouteHistoryAuthority } from "../../../../state/index.js";
import { civilDate, instant, type CivilDate, type Instant } from "../../../../time/index.js";
import { Money, money } from "../../../../values/index.js";
import { captureSourceData, immutableConfiguration, isImmutableSourceCapture, matchesCapturedSourceData } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { composeMedicareObligations, type MedicareCoordinationRequest,
  type MedicareObligation } from "../../health/medicare/coordination/index.js";
import { irmaaOriginalDigest } from "../../health/medicare/originalBinding/index.js";
import type { EffectivePeriod, MedicareElection } from "../../health/premiums/index.js";
import { coordinateSocialSecurity, type CoordinatedPayableAward } from "../../retirement/benefits/coordination/index.js";
import { bindSsaOriginals, type SsaOriginalHistory, type SsaOriginalPin,
  type SsaOriginalProvider } from "../../retirement/benefits/ssaOriginalBinding/index.js";
import { irmaaPinKey, observeMedicareBankIrmaa, requireIrmaaCandidate, validateIrmaaPin,
  type MedicareBankIrmaaPin } from "../medicareBank/originalSources.js";
import { bindMedicareRouteEvents, medicareRouteObligationEvidenceDigest,
  type MedicareRouteEventPlanInput, type QualifiedMedicareRouteEventPlan } from "./eventBinding.js";
import { nativeMonthInput, observeNativeMonth, type MedicareRouteMonthDescriptor, type MedicareRouteNativeMonthInput,
  type QualifiedMedicareRouteMonth } from "./monthDescriptor.js";
import { readMedicareRouteRunScope as readRunScope, observeInheritedMedicareRouteScope, qualifyMedicareRouteRunScope,
  type MedicareRouteRunScopeFreshness, type MedicareRouteRunScopeInventory, type MedicareRouteRunScopeQuery } from "./runScope.js";

export { medicareRouteObligationEvidenceDigest } from "./eventBinding.js";
export type { BankRouteEventCandidate, MedicareRouteEventPlan, MedicareRouteEventPlanInput,
  QualifiedMedicareRouteEventPlan, SsaRouteEventCandidate } from "./eventBinding.js";
export type { MedicareRouteMonthDescriptor, MedicareRouteNativeMonthInput, NativeMixedBankEventAddress,
  NativeMixedSsaEventAddress, QualifiedMedicareRouteMonth } from "./monthDescriptor.js";
export { createMixedMedicareRouteParticipant, type MixedMedicareRouteConfiguration } from "./execution.js";
export { medicareRouteRunScopeContent, medicareRouteRunScopeFreshnessVersion, medicareRouteRunScopeVersion } from "./runScope.js";
export type { MedicareRouteRunScopeInventory, MedicareRouteRunScopeOriginal, MedicareRouteRunScopeQuery,
  MedicareRouteRunScopeReference, MedicareRouteRunScopeFreshness, MedicareRouteRunSelection } from "./runScope.js";

export const medicareRouteOriginalVersion = "medicare-route-original/v1";
type Version = typeof medicareRouteOriginalVersion;
type Observation = Pick<RunContext, "asOf" | "dataCutoff">;

export interface MedicareRouteQuery extends Observation {
  readonly householdId: string;
  readonly period: EffectivePeriod;
}
export interface MedicareRouteOriginalDocument {
  readonly request: MedicareCoordinationRequest;
  readonly ssaPins: readonly SsaOriginalPin[];
  readonly irmaaPins: readonly MedicareBankIrmaaPin[];
}
export interface MedicareRouteOriginalPublication {
  readonly version: Version;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly issuer: string;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
  readonly status: "active" | "withdrawn";
  readonly document: MedicareRouteOriginalDocument;
}
export interface MedicareRouteOriginalInventory {
  readonly version: Version;
  readonly publisherId: string;
  readonly query: MedicareRouteQuery;
  readonly completeness: "complete";
  readonly checkedAt: Instant;
  readonly completeThrough: Instant;
  readonly activeRevisionId: string | null;
  readonly originals: readonly MedicareRouteOriginalPublication[];
}
export interface MedicareRouteOriginalProvider {
  readonly publisherId: string;
  readOriginals(query: MedicareRouteQuery): MedicareRouteOriginalInventory | undefined;
  readRunScope?(query: MedicareRouteRunScopeQuery): MedicareRouteRunScopeInventory | undefined;
  readRunScopeFreshness?(query: MedicareRouteRunScopeQuery): MedicareRouteRunScopeFreshness | undefined;
}
export interface MedicareRouteOriginalReference {
  readonly version: Version;
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly digest: string;
  readonly historyDigest: string;
  readonly query: MedicareRouteQuery;
}
export type MedicareCollectionRoute =
  | { readonly kind: "BANK"; readonly accountId: string }
  | { readonly kind: "SSA"; readonly awardId: string; readonly entitlementId: string;
      readonly workerRecordPersonId: string; readonly paymentClaimId: string };
export type MedicareRouteObligation = Pick<MedicareObligation, "claimId" | "personId" | "part" | "effectiveAt"
  | "coverageId" | "planId" | "recipientId" | "payerId" | "quoteId" | "memberBase" | "grossBase"
  | "employerShare" | "surcharge" | "memberObligation"> & {
  readonly collectionAt: CivilDate;
  readonly route: MedicareCollectionRoute;
  readonly zero: boolean;
  readonly evidenceDigest: string;
  /** Resolves to inventory.original.digest within this household month. */
  readonly originalRef: string;
};
export interface MedicareRouteSsaInstallment {
  readonly recipientPersonId: string;
  readonly awardId: string;
  readonly entitlementId: string;
  readonly workerRecordPersonId: string;
  readonly paymentClaimId: string;
  readonly collectionAt: CivilDate;
  readonly grossAmount: Money;
  readonly ssaOriginalDigest: string;
  readonly quotedAwardDigest: string;
  /** Resolves to inventory.original.digest within this household month. */
  readonly originalRef: string;
}
export interface MedicareRoutePartition {
  readonly original: MedicareRouteOriginalReference;
  readonly evidenceTier: "conditional";
  readonly committed: false;
  readonly postable: false;
  readonly netCashCoverage: "incomplete";
  readonly taxEffectsCoverage: "incomplete";
  readonly householdTotal: Money;
  readonly obligations: readonly MedicareRouteObligation[];
  readonly ssaInstallments: readonly MedicareRouteSsaInstallment[];
  readonly ssaNonpayments?: readonly { readonly personId: string; readonly coverage: "zero" | "not_applicable";
    readonly evidenceDigest: string; readonly paymentClaimId?: string }[];
  readonly excluded: readonly { readonly personId: string; readonly part: MedicareElection;
    readonly reason: string; readonly sourceId: string }[];
}
export interface QualifiedMedicareRouteOriginal {
  readonly inventory: MedicareRoutePartition;
  readonly verify: () => void;
}

const publishers = new Map<string, { readonly route: MedicareRouteOriginalProvider;
  readonly ssa: readonly SsaOriginalProvider[] }>();
let scopePublisher: { readonly publisherId: string; readonly read: NonNullable<MedicareRouteOriginalProvider["readRunScope"]>;
  readonly readFreshness: NonNullable<MedicareRouteOriginalProvider["readRunScopeFreshness"]> } | undefined;
const getScopePublisher = () => scopePublisher;
const identity = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 256;
const unique = (values: readonly string[]) => new Set(values).size === values.length;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const same = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
const eventInstant = (date: CivilDate) => instant(`${date}T00:00:00.000Z`);
const day = (at: Instant) => civilDate(at.slice(0, 10));
const later = (a: CivilDate, b: CivilDate) => a > b ? a : b;
const routeDiagnostic = "MEDICARE_ROUTE_ORIGINAL_NOT_ADMITTED";
const digestPattern = /^sha256:[a-f0-9]{64}$/;

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new ValidationError({ severity: "error", code: routeDiagnostic,
    entityType: "medicare_route", message });
}

export function registerMedicareRouteOriginalProvider(provider: MedicareRouteOriginalProvider,
  ssaProviders: readonly SsaOriginalProvider[] = []): void {
  const scope = Object.getOwnPropertyDescriptor(provider, "readRunScope");
  const freshness = Object.getOwnPropertyDescriptor(provider, "readRunScopeFreshness");
  need(scope === undefined ? !("readRunScope" in provider) && !("readRunScopeFreshness" in provider) :
    scopePublisher === undefined && scope.enumerable === true && typeof scope.value === "function" &&
    freshness?.enumerable === true && typeof freshness.value === "function" &&
    Reflect.ownKeys(provider).length === 4 && ["publisherId", "readOriginals"].every(key => {
      const field = Object.getOwnPropertyDescriptor(provider, key);
      return field?.enumerable === true && Object.hasOwn(field, "value");
    }),
  "Invalid or duplicate designated Medicare run scope reader");
  const { publisherId } = provider;
  need(identity(publisherId) && !publishers.has(publisherId) && typeof provider.readOriginals === "function" &&
    unique(ssaProviders.map(p => p.publisherId)) &&
    ssaProviders.every(p => identity(p.publisherId) && typeof p.readOriginals === "function"),
  "Invalid or duplicate original publisher registration");
  const designated = scope === undefined ? undefined : Object.freeze({ publisherId,
    read: scope.value.bind(provider), readFreshness: freshness!.value.bind(provider) });
  publishers.set(publisherId, Object.freeze({
    route: Object.freeze({ publisherId, readOriginals: provider.readOriginals.bind(provider) }),
    ssa: Object.freeze(ssaProviders.map(p => Object.freeze({
      publisherId: p.publisherId, readOriginals: p.readOriginals.bind(p),
    }))),
  }));
  if (designated !== undefined) scopePublisher = designated;
}

/** Addresses come from the designated provider's inventory for the actual run. */
export function readMedicareRouteRunScope(context: RunContext, observation?: Observation) {
  return readRunScope(getScopePublisher, context, observation);
}

/** A change commitment over the complete publication, independent of set enumeration. */
export function medicareRouteOriginalDigest(publication: MedicareRouteOriginalPublication): string {
  return irmaaOriginalDigest({ domain: medicareRouteOriginalVersion, publication });
}

/** Commits the complete original revision inventory to the historical query. */
export function medicareRouteHistoryDigest(publisherId: string, historicalQuery: MedicareRouteQuery,
  originals: readonly MedicareRouteOriginalPublication[]): string {
  return irmaaOriginalDigest({ domain: "medicare-route-history/v1", publisherId, historicalQuery, originals });
}

/** Commits the independently regenerated A1 quote used by the route composer. */
export function medicareRouteQuotedAwardDigest(quotedAward: CoordinatedPayableAward["quotedAward"]): string {
  return irmaaOriginalDigest({ domain: "medicare-route-quoted-award/v1", quotedAward });
}

function fields(value: object, allowed: string): void {
  need(typeof value === "object" && value !== null, "Expected a route original record");
  const prototype: unknown = Object.getPrototypeOf(value);
  const keys = allowed.split(" ");
  need((prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === "string" && keys.includes(key) && descriptor?.enumerable === true &&
      Object.hasOwn(descriptor, "value") && descriptor.value !== undefined;
  }),
  "Unexpected field in route original contract");
}

function items<T>(value: readonly T[]): readonly T[] {
  need(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype, "Expected a route original array");
  const keys = Reflect.ownKeys(value);
  need(keys.length === value.length + 1 && keys.every(key => {
    if (key === "length") return true;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < value.length &&
      descriptor?.enumerable === true && Object.hasOwn(descriptor, "value") && descriptor.value !== undefined;
  }), "Unexpected field in route original array");
  return value;
}

function validateQuery(query: MedicareRouteQuery): void {
  fields(query, "householdId period asOf dataCutoff");
  fields(query.period, "start endExclusive");
  const start = civilDate(query.period.start), end = civilDate(query.period.endExclusive);
  const year = Number(start.slice(0, 4)), month = Number(start.slice(5, 7));
  const nextMonth = month === 12 ? `${String(year + 1).padStart(4, "0")}-01-01`
    : `${start.slice(0, 4)}-${String(month + 1).padStart(2, "0")}-01`;
  need(identity(query.householdId) && start.endsWith("-01") && end === nextMonth &&
    instant(query.dataCutoff) <= instant(query.asOf), "Expected an exact household calendar month and forecast cutoff");
}

function validateDocumentRecords(document: MedicareRouteOriginalDocument): void {
  fields(document, "request ssaPins irmaaPins");
  const { request } = document;
  fields(request, "premiums irmaa inventories banks awards deductionTerms");
  fields(request.premiums, "householdId memberIds period coverages coordination");
  fields(request.irmaa, "householdId personIds period taxYear enrollments deaths rules histories overrides");
  fields(request.premiums.period, "start endExclusive");
  fields(request.irmaa.period, "start endExclusive");
  items(request.premiums.memberIds);
  items(request.irmaa.personIds);
  items(request.irmaa.deaths);
  items(request.awards);
  for (const pin of items(document.ssaPins)) {
    fields(pin, "publisherId sourceId sourceVersion originalId digest householdId recipientPersonId workerRecordPersonIds entitlementIds awardIds electionIds claimingMonths eventPeriod dataCutoff");
    fields(pin.eventPeriod, "start endExclusive");
    items(pin.workerRecordPersonIds);
    items(pin.entitlementIds);
    items(pin.awardIds);
    items(pin.electionIds);
    items(pin.claimingMonths);
  }
  for (const pin of items(document.irmaaPins)) {
    fields(pin, "publisherId query candidateDigest");
    fields(pin.query, "householdId personId birthDate coverageId part premiumTaxYear period eventAt knownAt");
    fields(pin.query.period, "start endExclusive");
  }
  validateEvidenceRecords(request);
}

function validateScope(document: MedicareRouteOriginalDocument, query: MedicareRouteQuery): void {
  const { premiums: p, irmaa: i, inventories } = document.request;
  need(p.householdId === query.householdId && i.householdId === query.householdId &&
    same(p.period, query.period) && same(i.period, query.period) &&
    i.taxYear === Number(query.period.start.slice(0, 4)) &&
    p.memberIds.length > 0 && p.memberIds.every(identity) && unique(p.memberIds) &&
    unique(i.personIds) && same([...p.memberIds].sort(compare), [...i.personIds].sort(compare)) &&
    same(inventories.map(v => v.personId).sort(compare), [...p.memberIds].sort(compare)) &&
    inventories.every(v => v.householdId === query.householdId &&
      v.start === query.period.start && v.endExclusive === query.period.endExclusive),
  "Route publication must cover the exact household roster and month");
}

// These entries describe exact immutable captures. Every qualification still
// reads the inventory, checks the scope, and binds the independent owners.
const checkedRouteDocuments = new WeakSet<MedicareRouteOriginalDocument>();
const capturedRouteDigests = new WeakMap<MedicareRouteOriginalPublication, string>();
const checkedRouteEvidenceCutoffs = new WeakMap<MedicareCoordinationRequest, Instant>();

function observeRoute(provider: MedicareRouteOriginalProvider, query: MedicareRouteQuery, checks: (() => void)[]) {
  const validate = (inventory: MedicareRouteOriginalInventory | undefined) => {
    need(inventory !== undefined, "Complete route publisher inventory required");
    need(inventory.version === medicareRouteOriginalVersion && inventory.publisherId === provider.publisherId &&
      same(inventory.query, query) && inventory.completeness === "complete" &&
      inventory.checkedAt === query.asOf && inventory.completeThrough === query.dataCutoff &&
      inventory.originals.length > 0, "Incomplete, foreign or stale original route inventory");
    for (const publication of inventory.originals) {
      need(publication.version === medicareRouteOriginalVersion &&
        [publication.sourceId, publication.issuer, publication.revisionId].every(identity) &&
        (publication.status === "active" || publication.status === "withdrawn") &&
        instant(publication.publishedAt) <= instant(publication.knownAt) && publication.knownAt <= query.dataCutoff,
      "Malformed or future route publication");
      validateScope(publication.document, query);
    }
    const revisions = [...inventory.originals].sort((a, b) => compare(a.knownAt, b.knownAt));
    const selected = revisions.at(-1)!;
    need(unique(revisions.map(p => p.revisionId)) && selected.status === "active" &&
      selected.revisionId === inventory.activeRevisionId && revisions.every((p, index) => {
      const prior = revisions[index - 1];
      return p.sourceId === selected.sourceId && p.issuer === selected.issuer &&
        (!prior || prior.publishedAt < p.publishedAt && prior.knownAt < p.knownAt);
    }), "Competing, ambiguous or withdrawn Medicare route original");
    return { selected, revisions };
  };
  const snapshot = (inventory: MedicareRouteOriginalInventory | undefined) => {
    if (inventory === undefined) return undefined;
    // The owning validators classify raw record errors using descriptors.
    // Only the recursively immutable captures can reuse those checks.
    fields(inventory, "version publisherId query completeness checkedAt completeThrough activeRevisionId originals");
    validateQuery(inventory.query);
    for (const publication of items(inventory.originals)) {
      fields(publication, "version sourceId revisionId issuer publishedAt knownAt status document");
      if (!checkedRouteDocuments.has(publication.document)) validateDocumentRecords(publication.document);
    }
    const captured = captureSourceData(inventory);
    for (const { document } of captured.originals) {
      if (isImmutableSourceCapture(document)) checkedRouteDocuments.add(document);
    }
    return captured;
  };
  const captured = snapshot(provider.readOriginals(query));
  const initial = validate(captured);
  checks.push(() => {
    const fresh = provider.readOriginals(query);
    need(fresh !== undefined, "Complete route publisher inventory required");
    if (matchesCapturedSourceData(captured, fresh)) return;
    // Classify invalid inventories before comparing valid publication sets.
    // Capture checks own data descriptors before inspecting the inventory.
    validate(snapshot(fresh));
    need(matchesCapturedSourceData(captured, fresh, true), "Route inventory changed during observation");
  });
  return initial;
}

const dateFields = new Set(["asOf", "publishedAt", "knownAt"]);
function knownBy(value: unknown, cutoff: Instant): boolean {
  if (value === null || typeof value !== "object" || value instanceof Money) return true;
  return Object.entries(value).every(([key, field]) =>
    dateFields.has(key) && typeof field === "string"
      ? (field.length === 10 ? eventInstant(civilDate(field)) : instant(field)) <= cutoff
      : knownBy(field, cutoff));
}

function qualifyAwards(awards: MedicareCoordinationRequest["awards"], pins: readonly SsaOriginalPin[],
  query: MedicareRouteQuery, observation: Observation, providers: readonly SsaOriginalProvider[],
  roster: readonly string[], checks: (() => void)[]) {
  const historicalDay = day(query.dataCutoff);
  need(awards.length <= pins.length && awards.every(award => pins.some(pin => pin.recipientPersonId === award.recipientPersonId)) && unique(awards.map(a => a.awardId)) &&
    unique(pins.map(p => p.recipientPersonId)) && unique(pins.flatMap(p => p.awardIds)) &&
    unique(pins.flatMap(p => p.entitlementIds)) && unique(pins.flatMap(p => p.electionIds)),
  "Missing, duplicate or competing A1 award pins");
  const payments = new Map<string, { payment: CoordinatedPayableAward; originalDigest: string; pin: SsaOriginalPin }>();
  const nonpayments: NonNullable<MedicareRoutePartition["ssaNonpayments"]>[number][] = [];
  for (const pin of pins) {
    const award = awards.find(a => a.recipientPersonId === pin.recipientPersonId);
    const provider = providers.find(p => p.publisherId === pin.publisherId);
    need(provider !== undefined && pin.householdId === query.householdId &&
      roster.includes(pin.recipientPersonId) && pin.dataCutoff === historicalDay && same(pin.eventPeriod, query.period),
    "Missing or foreign independent A1 original");

    const scopedOriginals = (history: SsaOriginalHistory) => history.originals.filter(o =>
      o.eventPeriod.start < pin.eventPeriod.endExclusive && pin.eventPeriod.start < o.eventPeriod.endExclusive &&
      o.knownAt <= history.query.knownAt && o.publishedAt <= history.query.dataCutoff);
    const bind = (dataCutoff: CivilDate, knownAt: CivilDate) => {
      let history: SsaOriginalHistory | undefined;
      const observed: SsaOriginalProvider = { publisherId: provider.publisherId, readOriginals: address => {
        const fresh = provider.readOriginals(address);
        if (history === undefined) {
          const current = captureSourceData(fresh);
          history = current;
          checks.push(() => {
            const fresh = provider.readOriginals(address);
            need(matchesCapturedSourceData(current, fresh) || matchesCapturedSourceData(current, fresh, true),
              "A1 history changed during observation");
          });
        } else if (!matchesCapturedSourceData(history, fresh)) {
          need(matchesCapturedSourceData(history, fresh, true), "A1 history changed during qualification");
          return captureSourceData(fresh);
        }
        return history;
      } };
      const bound = bindSsaOriginals({ householdId: query.householdId, knownAt, dataCutoff, horizon: query.period,
        pins: [{ ...pin, dataCutoff }] }, [observed]);
      const installment = bound.installments[0];
      const admittedOriginal = bound.originals[0];
      need(history !== undefined && bound.originals.length === 1 && admittedOriginal !== undefined && bound.coverage.length === 1 &&
        !bound.coverage[0]?.diagnosticCodes.length, "Independent A1 installment or nonpayment was not admitted");
      const relevant = scopedOriginals(history);
      // The binder verified the pin digest against the only overlapping
      // publication from this exact capture, on both of its owner reads.
      const selected = relevant.find(o => same(o.eventPeriod, pin.eventPeriod) && o.sourceId === pin.sourceId &&
        o.originalId === pin.originalId && o.version === pin.sourceVersion);
      need(selected !== undefined, "Independent A1 installment lacks its exact original");
      const coordinated = coordinateSocialSecurity({ householdId: query.householdId, knownAt, horizon: query.period,
        recipients: [selected.recipient] });
      const payment = coordinated.proposals[0];
      if (award === undefined) {
        need(bound.coverage[0]?.coverage === "not_applicable" && bound.installments.length === 0 && coordinated.proposals.length === 0 &&
          coordinated.diagnostics.length === 0, "Missing award requires independently sourced nonpayment");
        return { payment: undefined, selected, relevant, originalDigest: admittedOriginal.digest };
      }
      need(bound.coverage[0]?.coverage === "conditional" && bound.installments.length === 1 && installment !== undefined,
        "Independent A1 installment was not admitted");
      need(coordinated.diagnostics.length === 0 && coordinated.proposals.length === 1 && payment !== undefined &&
        selected.recipient.quotes.every(({ award: quote }) =>
          quote.benefitKind !== "pension" && quote.medicareDeduction === undefined) &&
        payment.claimId === installment.claimId && payment.effectiveAt === installment.effectiveAt &&
        payment.grossAmount.equals(installment.grossAmount) && same(payment.quotedAward, award),
      "Route award differs from the exact independently coordinated A1 installment");
      return { payment, selected, relevant, originalDigest: admittedOriginal.digest };
    };

    const historical = bind(historicalDay, later(award === undefined ? query.period.start : civilDate(award.commencement), historicalDay));
    if (observation.asOf !== query.asOf || observation.dataCutoff !== query.dataCutoff) {
      const current = bind(day(observation.dataCutoff), later(day(observation.asOf), historical.payment?.effectiveAt ?? query.period.start));
      // The owner binder still admits the full history and refuses any known revision.
      need((current.payment === undefined || historical.payment === undefined ? current.payment === historical.payment : same(current.payment, historical.payment)) &&
        matchesCapturedSourceData(historical.selected, current.selected, true) &&
        matchesCapturedSourceData(historical.relevant, current.relevant, true),
      "A1 original history changed at the current observation");
    }
    if (historical.payment !== undefined && award !== undefined) {
      payments.set(award.awardId, { payment: historical.payment, originalDigest: historical.originalDigest, pin });
      if (historical.payment.grossAmount.isZero()) nonpayments.push({ personId: pin.recipientPersonId, coverage: "zero",
        evidenceDigest: irmaaOriginalDigest({ pin, payment: historical.payment }), paymentClaimId: historical.payment.claimId });
    } else nonpayments.push({ personId: pin.recipientPersonId, coverage: "not_applicable", evidenceDigest: irmaaOriginalDigest(pin) });
  }
  return { payments, nonpayments };
}

const factUnion = <T>(facts: readonly T[]): T[] =>
  [...new Map(facts.map(fact => [irmaaOriginalDigest(fact), fact])).values()];

function qualifyIrmaa(rows: readonly MedicareObligation[], document: MedicareRouteOriginalDocument,
  query: MedicareRouteQuery, observation: Observation, checks: (() => void)[]) {
  const premiums = rows.filter(r => r.part === "part_b" || r.part === "part_d");
  const { irmaaPins, request: { irmaa } } = document;
  need(irmaaPins.length === premiums.length && unique(irmaaPins.map(pin => irmaaPinKey(pin.query))),
    "Each elected B/D premium requires one independent IRMAA pin");
  const births = new Map<string, CivilDate>();
  const admitted = irmaaPins.map(pin => {
    const row = premiums.find(r => irmaaPinKey(r) === irmaaPinKey(pin.query));
    const { personId, birthDate, knownAt } = pin.query;
    const priorBirth = births.get(personId);
    need(row !== undefined && knownAt === query.dataCutoff && (priorBirth === undefined || priorBirth === birthDate),
      "Foreign IRMAA pin or inconsistent beneficiary birth date");
    births.set(personId, birthDate);
    validateIrmaaPin(pin, row);
    const observed = observeMedicareBankIrmaa(pin, observation.dataCutoff);
    checks.push(observed.verify);
    return { row, pin, observed };
  });
  const enrollments = factUnion(admitted.flatMap(entry => entry.observed.facts.enrollments));
  const consumed = { enrollments, rules: factUnion(admitted.flatMap(e => e.observed.facts.rules)),
    histories: factUnion(admitted.flatMap(e => e.observed.facts.histories)), overrides: factUnion(admitted.flatMap(e => e.observed.facts.overrides)) };
  const requested = { enrollments: irmaa.enrollments, rules: irmaa.rules, histories: irmaa.histories, overrides: irmaa.overrides };
  need(matchesCapturedSourceData(consumed, requested) || matchesCapturedSourceData(consumed, requested, true),
  "IRMAA request differs from the exact independently consumed legal fact union");
  for (const entry of admitted) requireIrmaaCandidate(entry.row, entry.pin.query,
    { ...entry.observed.facts, enrollments: enrollments.filter(e => e.personId === entry.row.personId) });
  return admitted;
}

function validateEvidenceRecords(request: MedicareCoordinationRequest): void {
  const { premiums, irmaa, inventories, banks, deductionTerms } = request;
  const source = (value: object) => fields(value,
    "start endExclusive ruleSnapshotId jurisdiction ruleFamily sourcePublication asOf version projectionStatus");
  for (const e of items(irmaa.enrollments)) {
    fields(e, "start endExclusive coverageId personId householdId planId part elected source basePremium");
    source(e.source);
  }
  for (const rule of items(irmaa.rules)) {
    fields(rule, "source taxYear lookbackTaxYear currency monthlyConvention tables");
    source(rule.source);
    for (const table of items(rule.tables)) {
      fields(table, "filingStatus maritalState tiers");
      for (const tier of items(table.tiers)) fields(tier, "id lower lowerInclusive upper upperInclusive partBMonthly partDMonthly");
    }
  }
  for (const history of items(irmaa.histories)) {
    fields(history, "personId householdId taxYear taxReturnRef magi filingStatus maritalState source");
    source(history.source);
  }
  for (const override of items(irmaa.overrides)) {
    fields(override, "start endExclusive personId householdId taxYear magi filingStatus maritalState source incomeReference determinationId premiumTaxYear authority qualification applicableRuleSnapshotId lifeEventRef");
    source(override.source);
  }
  for (const inv of items(inventories)) {
    fields(inv, "start endExclusive householdId personId eventAt source parts surcharges advantageStandaloneD");
    source(inv.source);
    for (const entry of items(inv.parts)) {
      const status: unknown = Object.getOwnPropertyDescriptor(entry, "status")?.value;
      fields(entry, status === "elected" ? "part source status coverageId" : "part source status reason");
      need(entry.status === "elected" || entry.status === "excluded", "Invalid Medicare election status");
      source(entry.source);
    }
    for (const surcharge of items(inv.surcharges)) {
      fields(surcharge, "part status source reason");
      need(surcharge.status === "applicable" || surcharge.status === "not_applicable", "Invalid surcharge applicability");
      source(surcharge.source);
    }
    if (inv.advantageStandaloneD !== undefined) {
      fields(inv.advantageStandaloneD, "compatible source");
      source(inv.advantageStandaloneD.source);
    }
  }
  for (const coverage of items(premiums.coverages)) {
    fields(coverage, "start endExclusive id householdId memberIds planId planFamily sponsorId recipientId route eligibility medicare quote");
    const { quote, route, medicare } = coverage;
    items(coverage.memberIds);
    fields(quote, "quoteId source gross employer member schedule");
    fields(quote.schedule, "anchor frequency interval invalidDay amountBasis");
    if (medicare !== undefined) {
      fields(medicare, "premiumFor elected enrollmentEvidence compatibilityEvidence");
      source(medicare.enrollmentEvidence);
      source(medicare.compatibilityEvidence);
    }
    const kind: unknown = Object.getOwnPropertyDescriptor(route, "kind")?.value;
    fields(route, kind === "aftertax_bank" ? "kind payerId sourceAccountId evidence" :
      kind === "pretax_payroll" ? "kind payerId sponsorId employmentId evidence" : "kind payerId benefitId evidence");
    source(route.evidence);
    source(quote.source);
    for (const eligibility of items(coverage.eligibility)) {
      fields(eligibility, "memberId householdId planId eligible evidence");
      source(eligibility.evidence);
    }
  }
  for (const bank of items(banks)) {
    fields(bank, "start endExclusive householdId accountId accountKind ownerIds source");
    source(bank.source);
    items(bank.ownerIds);
  }
  for (const term of items(deductionTerms)) {
    fields(term, "start endExclusive householdId personId benefitId part coverageId recipientId permittedAmount source");
    source(term.source);
  }
  for (const fact of items(premiums.coordination)) {
    fields(fact, "coverageIds memberId admitsDistinctPremiums evidence");
    source(fact.evidence);
    items(fact.coverageIds);
  }
}

function requireRouteEvidence(request: MedicareCoordinationRequest, query: MedicareRouteQuery): void {
  const { premiums, irmaa, inventories, banks } = request;
  need(!irmaa.deaths.length && knownBy(request, query.dataCutoff),
    "Unsupported death facts or source evidence after the historical cutoff");
  for (const inv of inventories) {
    civilDate(inv.eventAt);
    if (inv.advantageStandaloneD !== undefined) {
      need(inv.advantageStandaloneD.compatible === true && ["advantage", "part_d"].every(part =>
        inv.parts.some(e => e.part === part && e.status === "elected")), "Unconsumed Advantage compatibility evidence");
    }
  }
  for (const { route, medicare, eligibility } of premiums.coverages) {
    need(medicare !== undefined && (route.kind === "aftertax_bank" || route.kind === "ssa_benefit_deduction_pending") &&
      eligibility.length === 1 && eligibility[0]?.eligible === true,
    "Expected one exact Medicare coverage and verified eligibility, with one collection route");
  }
  need(unique(banks.map(bank => bank.accountId)), "Duplicate BANK source");
  for (const bank of banks) {
    need(unique(bank.ownerIds) && bank.ownerIds.every(id => premiums.memberIds.includes(id)),
      "BANK source owners must resolve to distinct household members");
  }
  const pairs = new Set<string>();
  for (const fact of premiums.coordination) {
    need(fact.coverageIds.length >= 2 && unique(fact.coverageIds) &&
      fact.coverageIds.every(id => premiums.coverages.some(c => c.id === id && c.memberIds.includes(fact.memberId))),
    "Unconsumed or foreign premium coordination evidence");
    const ids = [...fact.coverageIds].sort(compare);
    for (const [index, a] of ids.entries()) for (const b of ids.slice(index + 1)) {
      const key = canonicalSerialize([fact.memberId, a, b]);
      need(!pairs.has(key), "Conflicting or duplicate premium coordination evidence");
      pairs.add(key);
    }
  }
}

function compilePartition(reference: MedicareRouteOriginalReference, publication: MedicareRouteOriginalPublication,
  observation: Observation, providers: readonly SsaOriginalProvider[], checks: (() => void)[]) {
  const { query } = reference;
  const { request, ssaPins } = publication.document;
  if (checkedRouteEvidenceCutoffs.get(request) !== query.dataCutoff) {
    requireRouteEvidence(request, query);
    if (isImmutableSourceCapture(request)) checkedRouteEvidenceCutoffs.set(request, query.dataCutoff);
  }
  const { payments, nonpayments } = qualifyAwards(request.awards, ssaPins, query, observation, providers, request.premiums.memberIds, checks);
  const composition = composeMedicareObligations({ ...request,
    awards: [...payments.values()].map(({ payment }) => payment.quotedAward) });
  const { obligations, householdTotal, premiumEvaluation, irmaaEvaluation } = composition;
  const elected = request.inventories.flatMap(inv => inv.parts.flatMap(entry => entry.status === "elected"
    ? [JSON.stringify(["medicare", query.householdId, inv.personId, entry.part, query.period.start])] : []));
  need(composition.medicareTotalCoverage === "complete" && composition.diagnostics.length === 0 &&
    householdTotal !== null && premiumEvaluation.diagnostics.every(d => d.affectedOutput !== "quoted_premium") &&
    irmaaEvaluation.diagnostics.every(d => d.diagnosticCode === "TOTAL_AND_SETTLEMENT_OWNER_PENDING") &&
    request.premiums.coverages.length === obligations.length && premiumEvaluation.proposals.length === obligations.length &&
    same(obligations.map(row => row.claimId).sort(compare), elected.sort(compare)),
  "Complete composed Medicare election and premium partition required");
  for (const { basePremium, coverageId } of request.irmaa.enrollments) {
    if (basePremium === undefined) continue;
    const row = obligations.find(o => o.coverageId === coverageId);
    need(row !== undefined && irmaaOriginalDigest(basePremium) === irmaaOriginalDigest(row.base),
      "Optional IRMAA base reference differs from the regenerated premium quote");
  }
  const legal = qualifyIrmaa(obligations, publication.document, query, observation, checks);

  const usedBanks = new Set<string>();
  const totals = new Map<string, Money>();
  let usedTerms = 0;
  const rows = obligations.map((row): MedicareRouteObligation => {
    const { claimId, personId, part, effectiveAt, coverageId, planId, recipientId, payerId, quoteId,
      memberBase, grossBase, employerShare, surcharge, memberObligation, intendedRoute } = row;
    const zero = memberObligation.isZero();
    let collectionAt = effectiveAt;
    let route: MedicareCollectionRoute;
    if (intendedRoute.kind === "aftertax_bank") {
      usedBanks.add(intendedRoute.sourceAccountId);
      route = { kind: "BANK", accountId: intendedRoute.sourceAccountId };
    } else {
      const { benefitId } = intendedRoute;
      const payment = payments.get(benefitId)?.payment;
      need(payment !== undefined && payment.recipientPersonId === personId &&
        (zero || part === "part_b" || part === "part_d"),
      "SSA deductions require the exact A1 installment and positive B/D or a sourced zero");
      usedTerms++;
      const total = (totals.get(benefitId) ?? money("0")).plus(memberObligation);
      need(total.amount.compare(payment.grossAmount.amount) <= 0, "Aggregate Medicare deduction exceeds qualified A1 gross");
      totals.set(benefitId, total);
      collectionAt = payment.effectiveAt;
      route = { kind: "SSA", awardId: benefitId, entitlementId: payment.quotedAward.entitlementId,
        workerRecordPersonId: payment.quotedAward.workerRecordPersonId, paymentClaimId: payment.claimId };
    }
    return { claimId, personId, part, effectiveAt, collectionAt, coverageId, planId, recipientId, payerId, quoteId,
      memberBase, grossBase, employerShare, surcharge, memberObligation, route, zero, originalRef: reference.digest,
      evidenceDigest: medicareRouteObligationEvidenceDigest(row) };
  });
  need(usedBanks.size === request.banks.length && usedTerms === request.deductionTerms.length,
    "Unconsumed BANK account or SSA deduction term");
  const availableAt = publication.knownAt;
  need(request.inventories.every(inv => availableAt <= eventInstant(inv.eventAt)) &&
    rows.every(row => availableAt <= eventInstant(row.effectiveAt) && availableAt <= eventInstant(row.collectionAt)) &&
    [...payments.values()].every(({ payment }) => availableAt <= eventInstant(payment.effectiveAt)),
  "Complete route original was unavailable at the earliest applicable event");
  const excluded = request.inventories.flatMap(inv => inv.parts.flatMap(entry => entry.status === "excluded"
    ? [{ personId: inv.personId, part: entry.part, reason: entry.reason, sourceId: entry.source.ruleSnapshotId }] : []))
    .sort((a, b) => compare(a.personId, b.personId) || compare(a.part, b.part));
  const ssaInstallments = [...payments.values()].filter(({ payment }) => payment.grossAmount.isPositive()).map(({ payment, originalDigest }): MedicareRouteSsaInstallment => {
    const { recipientPersonId, claimId, effectiveAt, grossAmount, quotedAward } = payment;
    const { awardId, entitlementId, workerRecordPersonId } = quotedAward;
    return { recipientPersonId, awardId, entitlementId, workerRecordPersonId, paymentClaimId: claimId,
      collectionAt: effectiveAt, grossAmount, ssaOriginalDigest: originalDigest,
      quotedAwardDigest: medicareRouteQuotedAwardDigest(quotedAward), originalRef: reference.digest };
  }).sort((a, b) => compare(a.collectionAt, b.collectionAt) || compare(a.recipientPersonId, b.recipientPersonId) ||
    compare(a.paymentClaimId, b.paymentClaimId));
  const inventory: MedicareRoutePartition = immutableConfiguration({ original: reference, evidenceTier: "conditional",
    committed: false, postable: false, netCashCoverage: "incomplete", taxEffectsCoverage: "incomplete", householdTotal,
    obligations: rows, ssaInstallments, excluded, ...(nonpayments.length ? { ssaNonpayments: nonpayments.sort((a, b) => compare(a.personId, b.personId)) } : {}) });
  return { inventory, obligations, payments, legal, document: publication.document };
}

function qualified<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof ValidationError && error.issues.every(issue =>
      issue.code === routeDiagnostic || issue.code === "MEDICARE_IRMAA_ORIGINAL_NOT_ADMITTED")) throw error;
    need(false, "Malformed Medicare route original or unavailable original reader");
  }
}

function readQualifiedRoute(reference: MedicareRouteOriginalReference, observation?: Observation) {
  fields(reference, "version publisherId sourceId revisionId digest historyDigest query");
  validateQuery(reference.query);
  const original = immutableConfiguration(reference);
  const { query } = original;
  const current = immutableConfiguration(observation ?? { asOf: query.asOf, dataCutoff: query.dataCutoff });
  need(instant(current.dataCutoff) <= instant(current.asOf) && current.asOf >= query.asOf &&
    current.dataCutoff >= query.dataCutoff, "Observation precedes the historical query or has an invalid cutoff");
  const providers = publishers.get(original.publisherId);
  need(original.version === medicareRouteOriginalVersion && [original.publisherId, original.sourceId, original.revisionId].every(identity) &&
    typeof original.digest === "string" && digestPattern.test(original.digest) &&
    typeof original.historyDigest === "string" && digestPattern.test(original.historyDigest) && providers !== undefined,
  "Malformed route reference or original publisher unavailable");
  const routeChecks: (() => void)[] = [];
  const legalChecks: (() => void)[] = [];
  const historical = observeRoute(providers.route, query, routeChecks);
  need(medicareRouteHistoryDigest(providers.route.publisherId, query, historical.revisions) === original.historyDigest,
    "Pinned route history digest mismatch");
  let digest = capturedRouteDigests.get(historical.selected);
  if (digest === undefined) {
    digest = medicareRouteOriginalDigest(historical.selected);
    if (isImmutableSourceCapture(historical.selected)) capturedRouteDigests.set(historical.selected, digest);
  }
  need(historical.selected.sourceId === original.sourceId &&
    historical.selected.revisionId === original.revisionId &&
    digest === original.digest,
  "Original route reference differs from the selected publication");
  if (current.asOf !== query.asOf || current.dataCutoff !== query.dataCutoff) {
    const observed = observeRoute(providers.route, immutableConfiguration({ householdId: query.householdId,
      period: query.period, asOf: current.asOf, dataCutoff: current.dataCutoff }), routeChecks);
    need(matchesCapturedSourceData(historical.revisions, observed.revisions) ||
      matchesCapturedSourceData(historical.revisions, observed.revisions, true),
      "Original route inventory changed at current observation");
  }
  const source = compilePartition(original, historical.selected, current, providers.ssa, legalChecks);
  const verify = () => qualified(() => {
    for (const check of legalChecks) check();
    for (const check of routeChecks) check();
  });
  return { ...source, verify };
}

/** Independently reconstruct the historical partition and reobserve the source inventories. */
export function qualifyMedicareRouteOriginal(reference: MedicareRouteOriginalReference,
  observation?: Observation): QualifiedMedicareRouteOriginal {
  return qualified(() => {
    const { inventory, verify } = readQualifiedRoute(reference, observation);
    verify();
    return Object.freeze({ inventory, verify });
  });
}

/** Bind proposed event selections to one independently reconstructed household month. */
export function qualifyMedicareRouteEventPlan(input: MedicareRouteEventPlanInput,
  observation?: Observation): QualifiedMedicareRouteEventPlan {
  return qualified(() => {
    fields(input, "reference runId request ssa bank");
    if (observation !== undefined) fields(observation, "asOf dataCutoff");
    const source = readQualifiedRoute(input.reference, observation);
    const plan = bindMedicareRouteEvents(input, source);
    source.verify();
    return Object.freeze({ plan, verify: source.verify });
  });
}

/** Prepare a conditional month against the actual registered native event originals. */
export function prepareMedicareRouteMonthDescriptor(input: MedicareRouteNativeMonthInput,
  observation?: Observation): QualifiedMedicareRouteMonth {
  return qualifyNativeMonth(input, observation);
}

/** Reconstruct the entire historical descriptor at the supplied observation. */
export function qualifyMedicareRouteMonthDescriptor(descriptor: MedicareRouteMonthDescriptor,
  observation?: Observation): QualifiedMedicareRouteMonth {
  return qualifyNativeMonth(descriptor, observation, descriptor);
}

function qualifyNativeMonth(input: MedicareRouteNativeMonthInput, observation?: Observation,
  claimed?: MedicareRouteMonthDescriptor) {
  return qualified(() => {
    const address = nativeMonthInput(input, observation, claimed !== undefined);
    const observed = immutableConfiguration(observation);
    const historical = immutableConfiguration(claimed);
    const result = observeNativeMonth(address, readQualifiedRoute(address.reference, observed), observed, historical);
    // Seal the captured originals before exposing due facts to either caller.
    // Keep the independent reread available for the caller's final release.
    result.verify();
    return Object.freeze({ ...result, verify: () => qualified(result.verify) });
  });
}

registerMedicareRouteHistoryAuthority({
  qualifyRunScope: (context, configuration, householdId) =>
    qualifyMedicareRouteRunScope(getScopePublisher, context, configuration, householdId),
  observeInheritedScope: (descriptor, observation) => observeInheritedMedicareRouteScope(getScopePublisher, descriptor, observation),
  qualify(descriptor, observation) {
    const { expected, verify, expenseLineage } = qualifyNativeMonth(descriptor, observation, descriptor);
    return Object.freeze({ expected, verify, expenseLineage });
  },
});
