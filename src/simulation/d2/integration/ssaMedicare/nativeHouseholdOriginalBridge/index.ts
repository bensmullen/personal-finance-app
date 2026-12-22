import { accountingTransactionId } from "../../../../../accounting/index.js";
import { ValidationError } from "../../../../../diagnostics/index.js";
import { claimId, settlementId } from "../../../../../semantics/identity.js";
import type { SsaDeductionSource, SsaPayableEvidence } from "../../../../../semantics/settlement.js";
import { registerHouseholdEconomicOriginalAuthority, ssaMedicarePaymentJournal,
  type HouseholdBankEventContext, type HouseholdBankRoutePin, type HouseholdEconomicWitness,
  type NativeHouseholdPostingAttachment, type SsaMedicarePaymentInput } from "../../../../../state/index.js";
import { civilDate, instant, type Instant } from "../../../../../time/index.js";
import { Currency, DecimalAmount, money, Money, Ratio, RoundingPolicy } from "../../../../../values/index.js";
import { immutableConfiguration } from "../../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../../run.js";
import { composeMedicareObligations, type MedicareCoordinationRequest, type MedicareObligation } from "../../../health/medicare/coordination/index.js";
import { irmaaOriginalDigest } from "../../../health/medicare/originalBinding/index.js";
import { coordinateSocialSecurity, type CoordinatedPayableAward } from "../../../retirement/benefits/coordination/index.js";
import { qualifyHouseholdBankRoute } from "../../householdBank/index.js";
import type { SsaMedicarePaymentFacts } from "../index.js";
import { observeMixedSsaLegalOriginals, reviewSsaMedicareOriginals, type SsaMedicareOriginalSources } from "../originalSources.js";
import { irmaaPinKey, requireIrmaaCandidate, type MedicareBankIrmaaObservation } from "../../medicareBank/originalSources.js";
import { at, fail, knownBy, prepareNativeDeductionBatch, qualifyRawPayment, requireCoordinatedPayable, same } from "./qualification.js";

export interface NativeSsaMedicareOriginalInput {
  readonly mode: "ssa-medicare-originals/v2";
  readonly context: HouseholdBankEventContext;
  readonly ssaPublisherId: string;
  readonly medicarePublisherId: string;
  readonly bankCashBefore: Money;
}

interface Publication<T> {
  readonly id: string;
  readonly revision: string;
  readonly issuer: string;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
  readonly status: "active" | "withdrawn";
  readonly document: T;
}
interface Inventory<T> {
  readonly event: Pick<HouseholdBankEventContext, "householdId" | "personId" | "eventId" | "eventAt">;
  readonly checkedAt: Instant;
  readonly completeThrough: Instant;
  readonly completeness: "complete" | "unknown";
  readonly originals: readonly Publication<T>[];
}
export interface SsaInstallmentOriginal {
  readonly recipient: Parameters<typeof coordinateSocialSecurity>[0]["recipients"][number];
  readonly award: SsaMedicareOriginalSources["ssa"];
  readonly payableSource: SsaDeductionSource;
  readonly withholding: {
    readonly awardId: string;
    readonly workerRecordId: string;
    readonly entitlementId: string;
    readonly amount: Money;
    readonly source: SsaDeductionSource;
    readonly jurisdiction?: "US:FEDERAL";
    readonly taxYear?: string;
    readonly payeeId?: string;
  };
  readonly bank: { readonly publisherId: string; readonly sourceId: string };
}
export interface MedicareInstallmentOriginal {
  readonly premiums: MedicareCoordinationRequest["premiums"];
  readonly inventories: MedicareCoordinationRequest["inventories"];
  readonly irmaa: MedicareCoordinationRequest["irmaa"];
  readonly surchargeOriginals: SsaMedicareOriginalSources["irmaa"];
  readonly deductionTerms: MedicareCoordinationRequest["deductionTerms"];
  readonly instructions: readonly {
    readonly part: "part_b" | "part_d";
    readonly premiumSource: SsaDeductionSource;
    readonly authorizationSource: SsaDeductionSource;
  }[];
}
type Reader<T> = (context: HouseholdBankEventContext) => Inventory<T> | undefined;
const ssaReaders = new Map<string, Reader<SsaInstallmentOriginal>>();
const medicareReaders = new Map<string, Reader<MedicareInstallmentOriginal>>();
const pairedPublishers = new Map<string, string>();
function requireOriginal(condition: boolean): asserts condition {
  if (!condition) throw new ValidationError({ severity: "error", code: "SSA_MEDICARE_NATIVE_ORIGINAL_NOT_ADMITTED",
    entityType: "ssa_medicare_payment", message: "Current independent SSA, Medicare and household BANK originals are required" });
}

/** Composition-time ports supply source documents and their revision histories. */
export function registerNativeSsaMedicareOriginalProviders(providers: {
  readonly ssa: { readonly publisherId: string; readonly readOriginals: Reader<SsaInstallmentOriginal> };
  readonly medicare: { readonly publisherId: string; readonly readOriginals: Reader<MedicareInstallmentOriginal> };
}): void {
  const ssaId = providers.ssa.publisherId, medicareId = providers.medicare.publisherId;
  requireOriginal(Boolean(ssaId.trim()) && Boolean(medicareId.trim()) && !ssaReaders.has(ssaId) && !medicareReaders.has(medicareId));
  function register(family: "ssa" | "medicare", publisherId: string) {
    registerHouseholdEconomicOriginalAuthority(family, publisherId, { qualify: (reference, context) => {
      try {
        // Opening cash is verified by the writer. It does not contribute to
        // the gross, deduction, net or either source witness.
        const qualified = qualifyNativeSsaMedicareInput({ mode: "ssa-medicare-originals/v2", context,
          ssaPublisherId: ssaId, medicarePublisherId: medicareId, bankCashBefore: zero });
        const witness = qualified.payment.nativeHousehold!.originals.find(row => row.original.family === family)!;
        if (!same(reference, witness.original)) return undefined;
        return { witness, context, requiredFamilies: ["ssa", "medicare"], transaction: ssaMedicarePaymentJournal(qualified.payment) };
      } catch { return undefined; }
    } });
  }
  register("ssa", ssaId);
  register("medicare", medicareId);
  ssaReaders.set(ssaId, providers.ssa.readOriginals.bind(providers.ssa));
  medicareReaders.set(medicareId, providers.medicare.readOriginals.bind(providers.medicare));
  pairedPublishers.set(ssaId, medicareId);
}

const zero = money("0");

function readCurrent<T>(reader: Reader<T> | undefined, context: HouseholdBankEventContext,
  digestOf = irmaaOriginalDigest) {
  requireOriginal(reader !== undefined);
  const read = () => reader(context);
  const inventory = immutableConfiguration(read());
  const { householdId, personId, eventId, eventAt, dataCutoff, asOf } = context;
  requireOriginal(inventory !== undefined && inventory.completeness === "complete" &&
    same(inventory.event, { householdId, personId, eventId, eventAt }) &&
    inventory.checkedAt === asOf && inventory.completeThrough === dataCutoff && inventory.originals.length <= 1200);
  const originals = inventory.originals;
  for (const original of originals) {
    instant(original.publishedAt); instant(original.knownAt);
    requireOriginal(Boolean(original.id.trim()) && Boolean(original.revision.trim()) && Boolean(original.issuer.trim()) &&
      original.publishedAt <= original.knownAt && (original.status === "active" || original.status === "withdrawn"));
  }
  requireOriginal(new Set(originals.map(row => row.revision)).size === originals.length &&
    new Set(originals.map(row => row.id)).size === 1);
  const visible = originals.filter(row => row.knownAt <= dataCutoff)
    .sort((a, b) => a.publishedAt < b.publishedAt ? 1 : a.publishedAt > b.publishedAt ? -1 : 0);
  const selected = visible[0];
  requireOriginal(selected !== undefined && selected.status === "active" &&
    selected.knownAt <= eventAt && selected.publishedAt !== visible[1]?.publishedAt);
  const digest = digestOf(inventory);
  return { selected, visible, unchanged: () => requireOriginal(digestOf(read()) === digest) };
}

type Observation = Pick<HouseholdBankEventContext, "asOf" | "dataCutoff">;

function nativeSsaAttachment(c: HouseholdBankEventContext, route: HouseholdBankRoutePin,
  ssaPublisherId: string, ssa: Publication<unknown>, medicarePublisherId: string,
  medicare: Publication<unknown>): NativeHouseholdPostingAttachment {
  const witness = (family: "ssa" | "medicare", publisherId: string, original: Publication<unknown>): HouseholdEconomicWitness => ({
    original: { version: "household-economic-original/v1", family, publisherId, sourceId: original.id,
      revisionId: original.revision, digest: irmaaOriginalDigest(original) },
    source: { kind: "organization", id: original.issuer }, payer: family === "ssa"
      ? { kind: "organization", id: original.issuer } : { kind: "person", id: c.personId },
    beneficiary: c.personId,
  });
  return { version: "native-household-posting/v1", transactionId: accountingTransactionId(c.eventId),
    family: "ssa", cashRole: "bank", context: c, route,
    originals: [witness("ssa", ssaPublisherId, ssa), witness("medicare", medicarePublisherId, medicare)] };
}

function originalPayable(s: SsaInstallmentOriginal, award: CoordinatedPayableAward, c: HouseholdBankEventContext): SsaPayableEvidence {
  const quoted = award.quotedAward;
  requireOriginal(s.withholding.awardId === quoted.awardId && s.withholding.workerRecordId === quoted.workerRecordPersonId &&
    s.withholding.entitlementId === quoted.entitlementId && quoted.benefitKind !== "pension");
  const identity = { householdId: c.householdId, recipientId: c.personId, workerRecordId: quoted.workerRecordPersonId,
    awardId: quoted.awardId, entitlementId: quoted.entitlementId, paymentId: award.claimId, rightClaimId: claimId(award.claimId),
    rightRecognitionId: `ssa-recognition:${award.claimId}`, paymentAt: c.eventAt };
  const withholding = s.withholding;
  const common = { payable: identity, amount: withholding.amount, source: withholding.source };
  requireOriginal(withholding.amount instanceof Money);
  const taxWithholding: SsaPayableEvidence["taxWithholding"] = withholding.amount.isZero()
    ? { ...common, status: "verified_zero" }
    : { ...common, status: "verified_positive", jurisdiction: withholding.jurisdiction!,
      taxYear: withholding.taxYear!, payeeId: withholding.payeeId! };
  if (!withholding.amount.isZero()) requireOriginal(withholding.jurisdiction === "US:FEDERAL" &&
    withholding.taxYear === c.eventAt.slice(0, 4) && originalId(withholding.payeeId));
  else requireOriginal(withholding.jurisdiction === undefined && withholding.taxYear === undefined && withholding.payeeId === undefined);
  return { ...identity, kind: "coordinated_ssa_payable", benefitKind: quoted.benefitKind,
    eligibility: "eligible", grossPayable: award.grossAmount, source: s.payableSource,
    taxWithholding };
}

function originalDeductions(m: MedicareInstallmentOriginal, rows: readonly MedicareObligation[],
  identity: SsaPayableEvidence, c: HouseholdBankEventContext) {
  return rows.map((row): SsaMedicarePaymentFacts["deductions"][number] => {
    const instructions = m.instructions.filter(item => item.part === row.part);
    requireOriginal(instructions.length === 1);
    const instruction = instructions[0]!;
    const premiumScope = { evidenceId: instruction.premiumSource.scopeId, householdId: row.householdId,
      beneficiaryId: row.personId, part: row.part, coverageId: row.coverageId, providerId: row.recipientId,
      periodStart: row.period.start, periodEndExclusive: row.period.endExclusive };
    const premium = { ...premiumScope, status: "complete" as const, base: row.memberBase, irmaa: row.surcharge, source: instruction.premiumSource };
    return { draft: { id: settlementId(`medicare-settlement:${row.claimId}`), settledAt: c.eventAt },
      terms: { authorizationId: instruction.authorizationSource.scopeId, receiptId: `medicare-receipt:${row.claimId}`,
        traceId: premium.evidenceId, route: "ssa_payable_deduction", payable: payableIdentity(identity), premium, premiumScope,
        obligationId: claimId(row.claimId), obligationRecognitionId: `medicare-recognition:${row.claimId}`,
        amount: row.memberObligation, partialDeduction: "forbidden", source: instruction.authorizationSource } };
  });
}

function payableIdentity({ householdId, recipientId, workerRecordId, awardId, entitlementId, paymentId,
  rightClaimId, rightRecognitionId, paymentAt }: SsaPayableEvidence) {
  return { householdId, recipientId, workerRecordId, awardId, entitlementId, paymentId, rightClaimId, rightRecognitionId, paymentAt };
}

export function qualifyNativeSsaMedicareInput(input: NativeSsaMedicareOriginalInput, observation?: Observation,
  retainSourceCheck?: (check: () => void) => void) {
  try {
    const result = rebuildNativeSsaMedicarePayment(immutableConfiguration(input), observation, retainSourceCheck);
    requireOriginal(result.payment !== undefined);
    return { payment: result.payment, raw: result.raw };
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    return fail("SSA_MEDICARE_SOURCE_INCOMPLETE", "Valid current SSA, Medicare and household BANK originals required");
  }
}

/** Independently admit an explicit zero award without constructing a financial right. */
export function observeNativeSsaZeroCoverage(input: NativeSsaMedicareOriginalInput, observation?: Observation): string {
  const result = rebuildNativeSsaMedicarePayment(immutableConfiguration(input), observation);
  requireOriginal(result.zeroCoverageDigest !== undefined);
  return result.zeroCoverageDigest;
}

function rebuildNativeSsaMedicarePayment(input: NativeSsaMedicareOriginalInput, observation?: Observation,
  retainSourceCheck?: (check: () => void) => void) {
  const c = input.context;
  instant(c.asOf); instant(c.dataCutoff); instant(c.eventAt);
  const { mode, ssaPublisherId, medicarePublisherId, bankCashBefore } = input;
  const { runId, eventId, eventAt, householdId, personId, bankAccountId, direction, asOf, dataCutoff } = c;
  requireOriginal(mode === "ssa-medicare-originals/v2" && direction === "credit" && dataCutoff <= asOf &&
    pairedPublishers.get(ssaPublisherId) === medicarePublisherId && same(input, { mode, ssaPublisherId, medicarePublisherId, bankCashBefore,
      context: { runId, eventId, eventAt, householdId, personId, bankAccountId, direction, asOf, dataCutoff } }));
  const ssa = readCurrent(ssaReaders.get(input.ssaPublisherId), c);
  const medicare = readCurrent(medicareReaders.get(input.medicarePublisherId), c);
  const s = ssa.selected.document, m = medicare.selected.document, date = civilDate(c.eventAt.slice(0, 10));
  const a1 = { householdId: c.householdId, horizon: m.premiums.period,
    knownAt: c.dataCutoff <= c.eventAt ? civilDate(c.dataCutoff.slice(0, 10)) : date, recipients: [s.recipient] };
  const output = coordinateSocialSecurity(a1), award = output.proposals[0];
  requireOriginal(output.diagnostics.length === 0 && output.proposals.length === 1 && award !== undefined &&
    date === award.effectiveAt && c.eventId === `ssa-medicare:${award.claimId}` && award.recipientPersonId === c.personId);
  const payable = originalPayable(s, award, c);
  const c2: MedicareCoordinationRequest = { premiums: m.premiums, inventories: m.inventories,
    irmaa: m.irmaa, deductionTerms: m.deductionTerms, banks: [], awards: [award.quotedAward] };
  const composed = composeMedicareObligations(c2);
  const positive = composed.obligations.filter(row => row.memberObligation.isPositive());
  requireOriginal(m.instructions.length === positive.length &&
    m.deductionTerms.length === composed.obligations.length);
  const deductions = originalDeductions(m, positive, payable, c);
  const { publisherId, sourceId } = s.bank;
  const bankRoute = () => qualifyHouseholdBankRoute(publisherId, sourceId, c);
  const route = bankRoute();
  const raw: SsaMedicarePaymentFacts = { a1, award, c2, payable, deductions, bankCashBefore: input.bankCashBefore,
    rightSettlementId: `ssa-settlement:${award.claimId}`,
    bank: { classification: "BANK", accountId: c.bankAccountId, householdId: c.householdId, personId: c.personId },
    originalSources: { mode: input.mode, dataCutoff: c.dataCutoff, ssa: s.award, irmaa: m.surchargeOriginals },
    nativeHousehold: nativeSsaAttachment(c, route, input.ssaPublisherId, ssa.selected, input.medicarePublisherId, medicare.selected),
  };
  let checkDomainSources: (() => void) | undefined;
  let payment: SsaMedicarePaymentInput | undefined;
  let zeroCoverageDigest: string | undefined;
  if (payable.grossPayable.isZero()) {
    requireOriginal(payable.taxWithholding.status === "verified_zero" && payable.taxWithholding.amount.isZero() &&
      composed.medicareTotalCoverage === "complete" && positive.length === 0 && knownBy(raw, c.dataCutoff));
    const review = reviewSsaMedicareOriginals(raw, dataCutoff, observation);
    review.composition(composed); review.finish();
    zeroCoverageDigest = irmaaOriginalDigest({ mode: "ssa-native-zero/v1", attachment: raw.nativeHousehold, payable, obligations: composed.obligations });
  } else payment = qualifyRawPayment(raw, householdId, personId, dataCutoff, input, observation,
    retainSourceCheck === undefined ? undefined : check => { checkDomainSources = check; });
  if (observation !== undefined && (observation.asOf !== c.asOf || observation.dataCutoff !== c.dataCutoff)) {
    requireOriginal(observation.dataCutoff >= c.dataCutoff && observation.asOf >= c.asOf);
    const observed = { ...c, asOf: observation.asOf, dataCutoff: observation.dataCutoff };
    const currentSsa = readCurrent(ssaReaders.get(input.ssaPublisherId), observed);
    const currentMedicare = readCurrent(medicareReaders.get(input.medicarePublisherId), observed);
    requireOriginal(same(currentSsa.selected, ssa.selected) && same(currentMedicare.selected, medicare.selected) &&
      same(qualifyHouseholdBankRoute(s.bank.publisherId, s.bank.sourceId, observed), route));
    currentSsa.unchanged(); currentMedicare.unchanged();
  }
  ssa.unchanged(); medicare.unchanged();
  requireOriginal(same(bankRoute(), route));
  // Keep only fresh read functions and commitments for an unchanged live
  // run boundary. Later-cutoff admission always rebuilds both originals.
  if (checkDomainSources !== undefined &&
      (observation === undefined || observation.asOf === asOf && observation.dataCutoff === dataCutoff)) {
    const checkSsa = ssa.unchanged, checkMedicare = medicare.unchanged;
    const checkDomain = checkDomainSources;
    retainSourceCheck?.(() => {
      checkDomain();
      checkSsa(); checkMedicare();
      requireOriginal(same(bankRoute(), route));
    });
  }
  return { payment, raw, zeroCoverageDigest };
}

interface NativePublicationCommitment {
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly issuer: string;
  readonly digest: string;
  readonly historyDigest: string;
}

function exactRecord(value: object, names: string): void {
  const keys = names.split(" ");
  requireOriginal(value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable === true && Object.hasOwn(field, "value") && field.value !== undefined;
    }));
}

const originalId = (id: unknown) => typeof id === "string" && id.trim() === id && id.length > 0 && id.length <= 256;

/** Set comparison for source facts, retaining the distinction between typed values and wire records. */
function originalFacts(value: unknown): string {
  if (value === null || typeof value !== "object") return canonicalSerialize(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === Money.prototype || prototype === Ratio.prototype || prototype === RoundingPolicy.prototype ||
      prototype === Currency.prototype || prototype === DecimalAmount.prototype) {
    requireOriginal(Object.isFrozen(value));
    return `domain:${canonicalSerialize(value)}`;
  }
  if (Array.isArray(value)) {
    requireOriginal(prototype === Array.prototype && Reflect.ownKeys(value).length === value.length + 1);
    return `[${Array.from({ length: value.length }, (_, index) => {
      const slot = Object.getOwnPropertyDescriptor(value, index);
      requireOriginal(slot?.enumerable === true && Object.hasOwn(slot, "value"));
      return originalFacts(slot.value);
    }).sort().join(",")}]`;
  }
  requireOriginal(prototype === Object.prototype || prototype === null);
  const keys = Reflect.ownKeys(value).map(key => {
    requireOriginal(typeof key === "string");
    return key;
  }).sort();
  return `{${keys.map(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    requireOriginal(field?.enumerable === true && Object.hasOwn(field, "value") && field.value !== undefined);
    return `${JSON.stringify(key)}:${originalFacts(field.value)}`;
  }).join(",")}}`;
}

function observeMixedPublication<T>(reader: Reader<T> | undefined, publisherId: string,
  context: HouseholdBankEventContext, observed: HouseholdBankEventContext) {
  requireOriginal(reader !== undefined);
  const observe = (requested: HouseholdBankEventContext) => readCurrent(query => {
    const raw = reader(query);
    requireOriginal(raw !== undefined);
    exactRecord(raw, "event checkedAt completeThrough completeness originals");
    exactRecord(raw.event, "householdId personId eventId eventAt");
    requireOriginal(Array.isArray(raw.originals) && Object.getPrototypeOf(raw.originals) === Array.prototype &&
      raw.originals.length <= 1200 && Reflect.ownKeys(raw.originals).length === raw.originals.length + 1);
    for (let index = 0; index < raw.originals.length; index++) {
      const slot = Object.getOwnPropertyDescriptor(raw.originals, index);
      requireOriginal(slot?.enumerable === true && Object.hasOwn(slot, "value"));
      exactRecord(slot.value, "id revision issuer publishedAt knownAt status document");
      const original = slot.value as Publication<T>;
      requireOriginal([original.id, original.revision, original.issuer].every(originalId));
      originalFacts(original.document);
    }
    requireOriginal(new Set(raw.originals.map(row => row.issuer)).size === 1 &&
      new Set(raw.originals.map(row => row.publishedAt)).size === raw.originals.length);
    return raw;
  }, requested, raw => irmaaOriginalDigest(originalFacts(raw)));
  const historical = observe(context);
  const current = same(context, observed) ? historical : observe(observed);
  const history = (visible: readonly Publication<T>[]) =>
    irmaaOriginalDigest({ domain: "medicare-native-installment-history/v1", publisherId, context, visible: originalFacts(visible) });
  const historyDigest = history(historical.visible);
  requireOriginal(history(current.visible) === historyDigest && same(current.selected, historical.selected));
  const selected = historical.selected;
  const commitment: NativePublicationCommitment = { publisherId, sourceId: selected.id, revisionId: selected.revision,
    issuer: selected.issuer, digest: irmaaOriginalDigest({ domain: "medicare-native-installment-original/v1",
      publication: originalFacts(selected) }), historyDigest };
  return { selected, commitment, verify: () => {
    historical.unchanged();
    if (current !== historical) current.unchanged();
  } };
}

/** Authenticate the native event pair and prepare the source-owned batch without a writer input. */
export function observeNativeMixedSsaEvent(input: {
  readonly context: HouseholdBankEventContext;
  readonly ssaPublisherId: string;
  readonly medicarePublisherId: string;
  readonly expected: CoordinatedPayableAward;
  readonly ssaPin: SsaMedicareOriginalSources["ssa"];
  readonly request: MedicareCoordinationRequest;
  readonly rows: readonly MedicareObligation[];
  readonly legal: readonly MedicareBankIrmaaObservation[];
}, observation: Observation) {
  const { context: c, ssaPublisherId, medicarePublisherId, expected, ssaPin, request, rows, legal } = input;
  requireOriginal(c.direction === "credit" && c.personId === expected.recipientPersonId &&
    c.eventId === `ssa-medicare:${expected.claimId}` && c.eventAt === at(expected.effectiveAt) &&
    pairedPublishers.get(ssaPublisherId) === medicarePublisherId);
  const observed = immutableConfiguration({ ...c, ...observation });
  const ssa = observeMixedPublication(ssaReaders.get(ssaPublisherId), ssaPublisherId, c, observed);
  const medicare = observeMixedPublication(medicareReaders.get(medicarePublisherId), medicarePublisherId, c, observed);
  const s = ssa.selected.document, m = medicare.selected.document;
  exactRecord(s, "recipient award payableSource withholding bank");
  exactRecord(s.withholding, s.withholding.amount.isZero() ? "awardId workerRecordId entitlementId amount source"
    : "awardId workerRecordId entitlementId amount source jurisdiction taxYear payeeId");
  exactRecord(s.bank, "publisherId sourceId");
  exactRecord(m, "premiums inventories irmaa surchargeOriginals deductionTerms instructions");
  const personId = c.personId;
  const knownAt = civilDate((c.dataCutoff < c.eventAt ? c.dataCutoff : c.eventAt).slice(0, 10));
  const a1 = { householdId: c.householdId, horizon: request.premiums.period, knownAt, recipients: [s.recipient] };
  const award = coordinateSocialSecurity(a1).proposals[0];
  requireOriginal(award !== undefined && same(award, expected) && same(s.award, ssaPin) &&
    knownBy(s, c.dataCutoff) && knownBy(m, c.dataCutoff));
  const payable = originalPayable(s, award, c);
  requireCoordinatedPayable({ a1, award, payable }, c.householdId, personId);

  const premiums = { ...request.premiums, memberIds: [personId],
    coverages: request.premiums.coverages.filter(coverage => coverage.memberIds.includes(personId)),
    coordination: request.premiums.coordination.filter(entry => entry.memberId === personId) };
  const inventories = request.inventories.filter(entry => entry.personId === personId);
  const deductionTerms = request.deductionTerms.filter(entry => entry.personId === personId);
  const union = <T>(facts: readonly T[]) => [...new Map(facts.map(fact => [irmaaOriginalDigest(fact), fact])).values()];
  const irmaa = { ...request.irmaa, personIds: [personId],
    deaths: request.irmaa.deaths.filter(entry => entry.personId === personId),
    enrollments: union(legal.flatMap(entry => entry.observed.facts.enrollments)),
    rules: union(legal.flatMap(entry => entry.observed.facts.rules)),
    histories: union(legal.flatMap(entry => entry.observed.facts.histories)),
    overrides: union(legal.flatMap(entry => entry.observed.facts.overrides)) };
  const equalSet = (left: unknown, right: unknown) => originalFacts(left) === originalFacts(right);
  requireOriginal(equalSet(m.premiums, premiums) && equalSet(m.inventories, inventories) &&
    equalSet(m.irmaa, irmaa) && equalSet(m.deductionTerms, deductionTerms) &&
    m.surchargeOriginals.length === legal.length);
  const nativePins = m.surchargeOriginals;
  const expectedByPart = new Map(legal.map(entry => [irmaaPinKey(entry.pin.query), entry]));
  const matched = nativePins.map(pin => {
    exactRecord(pin, "query candidateDigest");
    const entry = expectedByPart.get(irmaaPinKey(pin.query));
    requireOriginal(entry !== undefined &&
      same(pin.query, { ...entry.pin.query, eventAt: c.eventAt, knownAt: c.dataCutoff }));
    expectedByPart.delete(irmaaPinKey(pin.query));
    return entry;
  });
  const native = observeMixedSsaLegalOriginals({ context: c, a1, award, ssa: s.award, irmaa: nativePins }, observation);
  for (const [index, entry] of matched.entries()) {
    const actual = native.legal[index]!;
    requireOriginal(equalSet(actual.sources, entry.observed.sources) && equalSet(actual.facts, entry.observed.facts));
    const row = rows.find(row => irmaaPinKey(row) === irmaaPinKey(entry.pin.query));
    requireOriginal(row !== undefined);
    requireIrmaaCandidate(row, nativePins[index]!.query, { ...actual.facts, enrollments: irmaa.enrollments });
  }

  const deductions = rows.filter(row => row.intendedRoute.kind === "ssa_benefit_deduction_pending" &&
    row.intendedRoute.benefitId === award.quotedAward.awardId && row.memberObligation.isPositive());
  requireOriginal(m.instructions.length === deductions.length);
  for (const instruction of m.instructions) exactRecord(instruction, "part premiumSource authorizationSource");
  const batch = prepareNativeDeductionBatch(payable, originalDeductions(m, deductions, payable, c), deductions, deductionTerms, true);
  requireOriginal(originalId(s.bank.publisherId) && originalId(s.bank.sourceId));
  const bankRead = (context: HouseholdBankEventContext) =>
    qualifyHouseholdBankRoute(s.bank.publisherId, s.bank.sourceId, context);
  const bankRoute = bankRead(c);
  const moved = !same(c, observed);
  requireOriginal(!moved || same(bankRead(observed), bankRoute));
  return { candidate: { context: c, award, ssaPin: s.award, deductions }, conditional: batch.conditional,
    expectedPayment: { payable, right: batch.right, requests: batch.requests, bankAccountId: c.bankAccountId,
      rightSettlementId: settlementId(`ssa-settlement:${award.claimId}`),
      nativeHousehold: nativeSsaAttachment(c, bankRoute, ssaPublisherId, ssa.selected, medicarePublisherId, medicare.selected) },
    ssa: ssa.commitment, medicare: medicare.commitment, bankRoute, verify: () => {
      native.verify();
      ssa.verify();
      medicare.verify();
      requireOriginal(same(bankRead(c), bankRoute) && (!moved || same(bankRead(observed), bankRoute)));
    } };
}
