import { ValidationError } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import type { HouseholdBankEventContext } from "../../../../state/index.js";
import { civilDate, instant, type CivilDate, type Instant } from "../../../../time/index.js";
import { Currency, DecimalAmount, Money, money, Ratio, RoundingPolicy, USD } from "../../../../values/index.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize } from "../../../run.js";
import type { MedicareCoordinationRequest, MedicareObligation } from "../../health/medicare/coordination/index.js";
import { irmaaOriginalDigest } from "../../health/medicare/originalBinding/index.js";
import type { EffectivePeriod, PremiumSource } from "../../health/premiums/index.js";
import type { CoordinatedPayableAward } from "../../retirement/benefits/coordination/index.js";
import type { SsaOriginalPin } from "../../retirement/benefits/ssaOriginalBinding/index.js";
import type { HouseholdExpenseSourceRef } from "../householdBank/expenses.js";
import type { ConfirmedMedicareBankPremium } from "../medicareBank/index.js";
import { irmaaPinKey, isDedicatedMedicareExpense, requireIrmaaExpenseAddress } from "../medicareBank/originalSources.js";
import type { MedicareRouteObligation, MedicareRouteOriginalDocument, MedicareRouteOriginalReference,
  MedicareRoutePartition, MedicareRouteQuery, MedicareRouteSsaInstallment } from "./index.js";

export interface SsaRouteEventCandidate {
  readonly context: HouseholdBankEventContext;
  readonly award: CoordinatedPayableAward;
  readonly ssaPin: SsaOriginalPin;
  readonly deductions: readonly MedicareObligation[];
}

export interface BankRouteEventCandidate {
  readonly context: HouseholdBankEventContext;
  readonly confirmation: ConfirmedMedicareBankPremium;
}

export interface MedicareRouteEventPlanInput {
  readonly reference: MedicareRouteOriginalReference;
  readonly runId: string;
  readonly request: MedicareCoordinationRequest;
  readonly ssa: readonly SsaRouteEventCandidate[];
  readonly bank: readonly BankRouteEventCandidate[];
}

type PartEvidence = Pick<MedicareRouteObligation, "claimId" | "evidenceDigest">;
type EventIdentity = Pick<HouseholdBankEventContext, "eventId" | "eventAt" | "bankAccountId">;
type SsaEvent = Omit<MedicareRouteSsaInstallment, "originalRef"> & EventIdentity & {
  readonly conditionalDeduction: Money;
  readonly conditionalWithholding?: import("../../../../semantics/settlement.js").SsaPayableEvidence["taxWithholding"];
  readonly conditionalNet: Money;
  readonly deductions: readonly PartEvidence[];
};
type BankEvent = PartEvidence & EventIdentity & {
  readonly physicalClaimId: string;
  readonly expenseId: ConfirmedMedicareBankPremium["expenseId"];
  readonly primitiveIds: ConfirmedMedicareBankPremium["primitiveIds"];
  readonly personId: string;
  readonly payerId: string;
  readonly payableLiabilityId: ConfirmedMedicareBankPremium["payable"]["liabilityId"];
  readonly settlementPriority: number;
  readonly amount: Money;
  readonly householdExpenseSource: HouseholdExpenseSourceRef;
  readonly confirmationEvidenceDigest: string;
};
type ZeroCoverage = Pick<MedicareRouteObligation,
  "claimId" | "personId" | "part" | "collectionAt" | "route" | "evidenceDigest">;

export interface MedicareRouteEventPlan extends Pick<MedicareRoutePartition,
  "original" | "evidenceTier" | "committed" | "postable" | "netCashCoverage" | "taxEffectsCoverage" |
  "householdTotal" | "excluded"> {
  readonly version: "medicare-route-event-plan/v1";
  readonly runId: string;
  readonly ssa: readonly SsaEvent[];
  readonly bank: readonly BankEvent[];
  readonly zero: readonly ZeroCoverage[];
  readonly digest: string;
}

export interface QualifiedMedicareRouteEventPlan {
  readonly plan: MedicareRouteEventPlan;
  readonly verify: () => void;
}

const identity = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 256;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const midnight = (day: CivilDate) => instant(`${day}T00:00:00.000Z`);
const exact = (value: Money) => value instanceof Money && value.currency.equals(USD) &&
  value.amount.fitsScale(2) && !value.isNegative();

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new ValidationError({ severity: "error", code: "MEDICARE_ROUTE_ORIGINAL_NOT_ADMITTED",
    entityType: "medicare_route", message });
}

function data(value: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  need(descriptor?.enumerable === true && Object.hasOwn(descriptor, "value") && descriptor.value !== undefined,
    "Expected an event candidate data field");
  return descriptor.value;
}

function fields(value: object, names: string): void {
  need(value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null),
  "Expected an event candidate record");
  const keys = names.split(" ");
  need(Reflect.ownKeys(value).length === keys.length, "Unexpected event candidate fields");
  for (const key of keys) data(value, key);
}

function items<T>(value: readonly T[]): readonly T[] {
  need(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype &&
    Reflect.ownKeys(value).length === value.length + 1, "Expected a dense event candidate array");
  for (let index = 0; index < value.length; index++) data(value, index);
  return value;
}

function valueFields(value: object, prototype: object, names: readonly string[]): void {
  need(Object.getPrototypeOf(value) === prototype && Object.isFrozen(value) &&
    Reflect.ownKeys(value).length === names.length, "Invalid event candidate value type");
  for (const name of names) data(value, name);
}

/** Compare exact raw facts using the route publication's set semantics.
 * Check descriptors before reading and distinguish domain values from wire records. */
function fingerprint(value: unknown): string {
  if (value === null || typeof value !== "object") return canonicalSerialize(value);
  if (value instanceof Money) {
    valueFields(value, Money.prototype, ["amount", "currency"]);
    valueFields(value.amount, DecimalAmount.prototype, []);
    valueFields(value.currency, Currency.prototype, ["code", "minorUnitScale"]);
    need(value.currency.minorUnitScale === Currency.of(value.currency.code).minorUnitScale,
      "Invalid event candidate currency");
    return `money:${canonicalSerialize(value)}`;
  }
  if (value instanceof Ratio) {
    valueFields(value, Ratio.prototype, ["value"]);
    valueFields(value.value, DecimalAmount.prototype, []);
    return `ratio:${canonicalSerialize(value)}`;
  }
  if (value instanceof RoundingPolicy) {
    valueFields(value, RoundingPolicy.prototype, ["mode", "scale"]);
    return `rounding:${canonicalSerialize(value)}`;
  }
  if (Array.isArray(value)) return `[${items(value).map(fingerprint).sort(compare).join(",")}]`;
  const prototype: unknown = Object.getPrototypeOf(value);
  need(prototype === Object.prototype || prototype === null, "Unexpected event candidate value type");
  const keys = Reflect.ownKeys(value).map(key => {
    need(typeof key === "string", "Unexpected event candidate field key");
    return key;
  }).sort(compare);
  return `{${keys.map(key => `${JSON.stringify(key)}:${fingerprint(data(value, key))}`).join(",")}}`;
}

/** Commits the full recomposed obligation, including its base, route and legal candidate. */
export function medicareRouteObligationEvidenceDigest(obligation: MedicareObligation): string {
  return irmaaOriginalDigest({ domain: "medicare-route-obligation/v1", obligation });
}

function requireObligation(candidate: MedicareObligation, original: MedicareObligation, digest: string): void {
  need(fingerprint(candidate) === fingerprint(original) && medicareRouteObligationEvidenceDigest(candidate) === digest,
    "Candidate must name the exact composed Part obligation and raw evidence");
}

function canonicalId(kind: string, value: string): void {
  need(typeof value === "string" && domainId(kind, value) === value, "Expected a canonical physical domain identity");
}

function checkContext(context: HouseholdBankEventContext, query: MedicareRouteQuery, runId: string,
  expected: { readonly personId: string; readonly direction: "credit" | "debit";
    readonly eventId: string; readonly eventAt: Instant }): void {
  fields(context, "runId eventId eventAt householdId personId bankAccountId direction asOf dataCutoff");
  canonicalId("household", context.householdId);
  canonicalId("person", context.personId);
  canonicalId("account", context.bankAccountId);
  need(context.runId === runId && context.householdId === query.householdId && context.personId === expected.personId &&
    context.direction === expected.direction && context.eventId === expected.eventId && context.eventAt === expected.eventAt &&
    context.asOf === query.asOf && context.dataCutoff === query.dataCutoff, "Candidate must match the historical event context");
}

function checkPremiumSource(source: PremiumSource, cutoff: CivilDate, period: EffectivePeriod): void {
  fields(source, "start endExclusive ruleSnapshotId jurisdiction ruleFamily sourcePublication asOf version projectionStatus");
  need(source.projectionStatus === "verified" && source.jurisdiction === "US" &&
    civilDate(source.asOf) <= cutoff && civilDate(source.start) <= period.start &&
    civilDate(source.endExclusive) >= period.endExclusive &&
    [source.ruleSnapshotId, source.ruleFamily, source.sourcePublication, source.version].every(identity),
  "Expected effective event-known BANK and payable evidence");
}

function expenseAddress(source: HouseholdExpenseSourceRef | undefined, beneficiary: string): HouseholdExpenseSourceRef {
  need(source !== undefined, "Positive BANK selection requires a compact expense original address");
  fields(source, "version bank original beneficiary");
  const { original, bank } = source;
  fields(original, "version family publisherId sourceId revisionId digest");
  fields(bank, "publisherId sourceId");
  need(source.version === "household-expense-source/v1" && source.beneficiary === beneficiary &&
    original.version === "household-economic-original/v1" && original.family === "medicare" &&
    [original.publisherId, original.sourceId, original.revisionId, bank.publisherId, bank.sourceId].every(identity) &&
    typeof original.digest === "string" && /^(sha256:)?[a-f0-9]{64}$/.test(original.digest),
  "Invalid Medicare expense original address");
  return source;
}

function bindBankEvent(candidate: BankRouteEventCandidate, row: MedicareRouteObligation, original: MedicareObligation,
  query: MedicareRouteQuery, runId: string, pins: MedicareRouteOriginalDocument["irmaaPins"]): BankEvent {
  const { confirmation, context } = candidate;
  const { bank, payable, expenseId, primitiveIds, settlementPriority } = confirmation;
  requireObligation(confirmation.obligation, original, row.evidenceDigest);
  fields(bank, "accountId householdId payerId classification evidence");
  fields(payable, "liabilityId householdId payerId coverageId personId part recipientId quoteId period evidence");
  fields(payable.period, "start endExclusive");
  fields(primitiveIds, "indexGrowth inflationLink recurrence");
  const eventAt = midnight(row.collectionAt);
  const physicalClaimId = `obligation:recognition:expense:${expenseId}:${eventAt}`;
  const eventId = `settlement:${physicalClaimId}`;
  checkContext(context, query, runId, { personId: row.payerId, direction: "debit", eventId, eventAt });
  need(row.route.kind === "BANK" && bank.classification === "BANK" && bank.accountId === row.route.accountId &&
    context.bankAccountId === bank.accountId && bank.householdId === original.householdId && bank.payerId === row.payerId &&
    payable.householdId === original.householdId && payable.payerId === row.payerId && payable.coverageId === row.coverageId &&
    payable.personId === row.personId && payable.part === row.part && payable.recipientId === row.recipientId &&
    payable.quoteId === row.quoteId && fingerprint(payable.period) === fingerprint(original.period),
  "BANK and payable must match the selected Part and its named payer");
  const cutoff = civilDate((query.dataCutoff < eventAt ? query.dataCutoff : eventAt).slice(0, 10));
  checkPremiumSource(bank.evidence, cutoff, original.period);
  checkPremiumSource(payable.evidence, cutoff, original.period);
  canonicalId("expense", expenseId);
  canonicalId("liability", payable.liabilityId);
  for (const id of Object.values(primitiveIds)) canonicalId("primitive-instance", id);
  need(Number.isSafeInteger(settlementPriority) && settlementPriority >= 0, "Explicit BANK settlement priority required");
  need([row.memberBase, row.grossBase, row.employerShare, row.surcharge, row.memberObligation].every(exact),
    "BANK premium amounts must be exact USD cents");
  const householdExpenseSource = expenseAddress(confirmation.householdExpenseSource, row.personId);
  if (row.part === "part_b" || row.part === "part_d") {
    const pin = pins.find(p => irmaaPinKey(p.query) === irmaaPinKey(original));
    need(pin !== undefined && isDedicatedMedicareExpense(householdExpenseSource),
      "B/D selection requires the dedicated Medicare expense publisher and original pin");
    const peers = pins.filter(p => p !== pin && p.query.personId === row.personId);
    requireIrmaaExpenseAddress(confirmation, pin, peers);
  } else {
    need(!isDedicatedMedicareExpense(householdExpenseSource), "Dedicated IRMAA expense addresses require a B/D Part");
  }
  return { claimId: row.claimId, evidenceDigest: row.evidenceDigest, physicalClaimId, expenseId, primitiveIds, eventId, eventAt,
    personId: row.personId, payerId: row.payerId, bankAccountId: bank.accountId, payableLiabilityId: payable.liabilityId,
    settlementPriority, amount: row.memberObligation, householdExpenseSource,
    confirmationEvidenceDigest: irmaaOriginalDigest({ domain: "medicare-route-bank-confirmation/v1",
      bankEvidence: bank.evidence, payableEvidence: payable.evidence }) };
}

/** Pure selection against reconstructed facts. Only index.ts admits sources. */
export function bindMedicareRouteEvents(input: MedicareRouteEventPlanInput, source: {
  readonly inventory: MedicareRoutePartition;
  readonly document: MedicareRouteOriginalDocument;
  readonly obligations: readonly MedicareObligation[];
  readonly payments: ReadonlyMap<string, { readonly payment: CoordinatedPayableAward }>;
}, nativeWithholding?: ReadonlyMap<string, import("../../../../semantics/settlement.js").SsaPayableEvidence["taxWithholding"]>): MedicareRouteEventPlan {
  const { inventory, document } = source;
  const { original, evidenceTier, committed, postable, netCashCoverage, taxEffectsCoverage, householdTotal, excluded } = inventory;
  const { runId } = input;
  const { query } = original;
  need(identity(runId) && fingerprint(input.request) === fingerprint(document.request),
    "Expected the exact original household-month request and run identity");
  const obligations = new Map(source.obligations.map(o => [o.claimId, o]));
  const bankRows = new Map<string, MedicareRouteObligation>();
  const ssaRows = new Map<string, Map<string, MedicareRouteObligation>>();
  const zero: ZeroCoverage[] = [];
  for (const row of inventory.obligations) {
    const { claimId, personId, part, collectionAt, route, evidenceDigest } = row;
    if (row.zero) zero.push({ claimId, personId, part, collectionAt, route, evidenceDigest });
    else if (route.kind === "BANK") bankRows.set(claimId, row);
    else {
      const rows = ssaRows.get(route.paymentClaimId) ?? new Map();
      rows.set(claimId, row);
      ssaRows.set(route.paymentClaimId, rows);
    }
  }

  const installments = new Map(inventory.ssaInstallments.map(row => [row.paymentClaimId, row]));
  const pins = new Map(document.ssaPins.map(pin => [pin.recipientPersonId, pin]));
  const ssa = items(input.ssa).map((candidate): SsaEvent => {
    fields(candidate, "context award ssaPin deductions");
    const { context, award, ssaPin, deductions } = candidate;
    // Validate the full shape before inspecting the caller's claim identity.
    const awardFacts = fingerprint(award);
    const installment = installments.get(award.claimId);
    const payment = installment && source.payments.get(installment.awardId)?.payment;
    const pin = installment && pins.get(installment.recipientPersonId);
    need(installment !== undefined && payment !== undefined && pin !== undefined &&
      awardFacts === fingerprint(payment) && canonicalSerialize(award) === canonicalSerialize(payment) &&
      fingerprint(ssaPin) === fingerprint(pin),
    "Expected one exact independently reconstructed SSA payment and pin");
    installments.delete(award.claimId);
    const { originalRef: _originalRef, ...selection } = installment;
    const eventAt = midnight(selection.collectionAt), eventId = `ssa-medicare:${selection.paymentClaimId}`;
    checkContext(context, query, runId, { personId: selection.recipientPersonId, direction: "credit", eventAt, eventId });
    const rows = ssaRows.get(selection.paymentClaimId) ?? new Map<string, MedicareRouteObligation>();
    let conditionalDeduction = money("0");
    const selected = items(deductions).map(candidateRow => {
      const claimId = Object.getOwnPropertyDescriptor(candidateRow, "claimId")?.value as string | undefined;
      const row = claimId === undefined ? undefined : rows.get(claimId);
      need(row !== undefined, "Unexpected, zero, or duplicate SSA deduction");
      requireObligation(candidateRow, obligations.get(row.claimId)!, row.evidenceDigest);
      need(exact(row.memberObligation), "SSA deduction must be exact USD cents");
      rows.delete(row.claimId);
      conditionalDeduction = conditionalDeduction.plus(row.memberObligation);
      return { claimId: row.claimId, evidenceDigest: row.evidenceDigest };
    }).sort((a, b) => compare(a.claimId, b.claimId));
    need(rows.size === 0 && exact(selection.grossAmount), "Complete positive SSA deduction set and exact gross required");
    const withholding = nativeWithholding?.get(eventId);
    need(nativeWithholding === undefined || withholding !== undefined && exact(withholding.amount) &&
      withholding.payable.paymentId === selection.paymentClaimId && withholding.payable.recipientId === selection.recipientPersonId &&
      withholding.payable.paymentAt === eventAt, "Exact native SSA withholding identity required");
    const conditionalNet = selection.grossAmount.minus(conditionalDeduction).minus(withholding?.amount ?? money("0"));
    need(!conditionalNet.isNegative(), "SSA deduction and withholding exceed independently reconstructed gross");
    return { ...selection, eventAt, eventId, bankAccountId: context.bankAccountId, conditionalDeduction, conditionalNet,
      ...(withholding?.status === "verified_positive" ? { conditionalWithholding: withholding } : {}),
      deductions: selected };
  });
  need(installments.size === 0, "Missing expected SSA event");

  const physicalIds = new Set<string>();
  const physicalClaims = new Set<string>();
  const eventIds = new Set(ssa.map(event => event.eventId));
  const creditSlots = new Set(ssa.map(event => canonicalSerialize([event.bankAccountId, event.eventAt])));
  const prioritySlots = new Set<string>();
  const bank = items(input.bank).map(candidate => {
    fields(candidate, "context confirmation");
    fields(candidate.confirmation, "obligation expenseId primitiveIds settlementPriority bank payable householdExpenseSource");
    const claimId = Object.getOwnPropertyDescriptor(candidate.confirmation.obligation, "claimId")?.value as string | undefined;
    const row = claimId === undefined ? undefined : bankRows.get(claimId);
    need(row !== undefined, "Unexpected, zero, or duplicate BANK obligation");
    const event = bindBankEvent(candidate, row, obligations.get(row.claimId)!, query, runId, document.irmaaPins);
    bankRows.delete(row.claimId);
    const ids = [event.expenseId, ...Object.values(event.primitiveIds)];
    need(new Set(ids).size === ids.length && ids.every(id => !physicalIds.has(id)) &&
      !physicalClaims.has(event.physicalClaimId) && !eventIds.has(event.eventId),
    "Duplicate BANK expense, primitive, physical claim, or event identity");
    for (const id of ids) physicalIds.add(id);
    physicalClaims.add(event.physicalClaimId);
    eventIds.add(event.eventId);
    const prioritySlot = canonicalSerialize([event.bankAccountId, event.eventAt, event.settlementPriority]);
    need(!prioritySlots.has(prioritySlot), "Same-account BANK events require distinct priorities");
    prioritySlots.add(prioritySlot);
    need(!creditSlots.has(canonicalSerialize([event.bankAccountId, event.eventAt])),
      "Same-account same-instant SSA and BANK selections require a shared contention policy");
    return event;
  });
  need(bankRows.size === 0, "Missing expected BANK event");

  const byEvent = (a: EventIdentity, b: EventIdentity) => compare(a.eventAt, b.eventAt) || compare(a.eventId, b.eventId);
  const facts = { version: "medicare-route-event-plan/v1" as const, original, runId, evidenceTier, committed, postable,
    netCashCoverage, taxEffectsCoverage, householdTotal, ssa: ssa.sort(byEvent), bank: bank.sort(byEvent),
    zero: zero.sort((a, b) => compare(a.claimId, b.claimId)), excluded };
  return immutableConfiguration({ ...facts, digest: irmaaOriginalDigest({ domain: facts.version, facts }) });
}
