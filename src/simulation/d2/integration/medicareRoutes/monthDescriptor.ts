import { ValidationError } from "../../../../diagnostics/index.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../funding/index.js";
import { domainId } from "../../../../identity/index.js";
import { medicareRouteInventoryKey, type HouseholdBankEventContext, type HouseholdBankRoutePin,
  type MedicareRouteDueExpectation } from "../../../../state/index.js";
import { claimId } from "../../../../semantics/identity.js";
import { instant } from "../../../../time/index.js";
import { immutableConfiguration, matchesCapturedSourceData } from "../../../r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import type { MedicareObligation } from "../../health/medicare/coordination/index.js";
import { irmaaOriginalDigest } from "../../health/medicare/originalBinding/index.js";
import type { CoordinatedPayableAward } from "../../retirement/benefits/coordination/index.js";
import type { SsaOriginalPin } from "../../retirement/benefits/ssaOriginalBinding/index.js";
import type { HouseholdExpenseSourceRef } from "../householdBank/expenses.js";
import type { ConfirmedMedicareBankPremium } from "../medicareBank/index.js";
import { medicareBankStreamLineage, observeNativeMixedBankEvent, orderMedicareBankFacts,
  type MedicareBankIrmaaObservation } from "../medicareBank/originalSources.js";
import { observeNativeMixedSsaEvent } from "../ssaMedicare/nativeHouseholdOriginalBridge/index.js";
import { bindMedicareRouteEvents, type MedicareRouteEventPlan, type QualifiedMedicareRouteEventPlan } from "./eventBinding.js";
import type { MedicareRouteOriginalDocument, MedicareRouteOriginalReference, MedicareRoutePartition } from "./index.js";

export interface NativeMixedSsaEventAddress {
  readonly paymentClaimId: string;
  readonly ssaPublisherId: string;
  readonly medicarePublisherId: string;
  readonly bankAccountId: HouseholdBankEventContext["bankAccountId"];
}
export interface NativeMixedBankEventAddress {
  readonly claimId: string;
  readonly expenseId: ConfirmedMedicareBankPremium["expenseId"];
  readonly source: HouseholdExpenseSourceRef;
}
export interface MedicareRouteNativeMonthInput {
  readonly reference: MedicareRouteOriginalReference;
  readonly runId: RunContext["runId"];
  readonly scenarioId: RunContext["scenarioId"];
  readonly ssa: readonly NativeMixedSsaEventAddress[];
  readonly bank: readonly NativeMixedBankEventAddress[];
}

type Event = Pick<HouseholdBankEventContext, "eventId" | "eventAt" | "personId" | "bankAccountId">;
type SsaPublication = ReturnType<typeof observeNativeMixedSsaEvent>["ssa"];

interface SsaDescriptor extends NativeMixedSsaEventAddress, Event {
  readonly ssaOriginal: SsaPublication;
  readonly medicareOriginal: SsaPublication;
  readonly bankRoute: HouseholdBankRoutePin;
}

interface BankDescriptor extends NativeMixedBankEventAddress, Event {
  readonly payerId: string;
  readonly physicalClaimId: string;
  readonly expenseDigest: string;
  readonly bankRoute: HouseholdBankRoutePin;
}

/** A source address and change commitment. Admission and durable state belong to the writers. */
export interface MedicareRouteMonthDescriptor extends Omit<MedicareRouteNativeMonthInput, "ssa" | "bank"> {
  readonly version: "medicare-route-month/v1";
  readonly monthKey: string;
  readonly eventPlanDigest: string;
  readonly ssa: readonly SsaDescriptor[];
  readonly bank: readonly BankDescriptor[];
  readonly digest: string;
}
export interface QualifiedMedicareRouteMonth extends QualifiedMedicareRouteEventPlan {
  readonly descriptor: MedicareRouteMonthDescriptor;
  readonly expenseLineage: readonly string[];
  readonly expected: readonly MedicareRouteDueExpectation[];
}

type Observation = Pick<RunContext, "asOf" | "dataCutoff">;
type MonthSource = {
  readonly inventory: MedicareRoutePartition;
  readonly document: MedicareRouteOriginalDocument;
  readonly obligations: readonly MedicareObligation[];
  readonly payments: ReadonlyMap<string, { readonly payment: CoordinatedPayableAward; readonly pin: SsaOriginalPin }>;
  readonly legal: readonly MedicareBankIrmaaObservation[];
  readonly verify: () => void;
};

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new ValidationError({ severity: "error", code: "MEDICARE_ROUTE_ORIGINAL_NOT_ADMITTED",
    entityType: "medicare_route", message });
}

function field(record: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  need(descriptor?.enumerable === true && Object.hasOwn(descriptor, "value") && descriptor.value !== undefined,
    "Expected an own data field in the native month contract");
  return descriptor.value;
}
function fields(record: object, names: string): void {
  need(record !== null && typeof record === "object" &&
    (Object.getPrototypeOf(record) === Object.prototype || Object.getPrototypeOf(record) === null),
  "Expected a native month record");
  const keys = names.split(" ");
  need(Reflect.ownKeys(record).length === keys.length, "Unexpected native month fields");
  for (const key of keys) field(record, key);
}
function records<T>(values: readonly T[]): readonly T[] {
  need(Array.isArray(values) && Object.getPrototypeOf(values) === Array.prototype &&
    Reflect.ownKeys(values).length === values.length + 1, "Expected a dense native event array");
  for (let index = 0; index < values.length; index++) field(values, index);
  return values;
}

const text = (id: unknown, max = 256): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= max && id.trim() === id;
function id(kind: string, value: string): void {
  need(typeof value === "string" && domainId(kind, value) === value, "Invalid native month domain identity");
}
function sha(digest: string): void {
  need(typeof digest === "string" && /^sha256:[0-9a-f]{64}$/.test(digest), "Invalid native source commitment");
}
function publication(value: SsaPublication): void {
  fields(value, "publisherId sourceId revisionId issuer digest historyDigest");
  need([value.publisherId, value.sourceId, value.revisionId, value.issuer].every(v => text(v)), "Invalid native publication identity");
  sha(value.digest); sha(value.historyDigest);
}
function bankPin(pin: HouseholdBankRoutePin): void {
  const hasOwner = Object.hasOwn(pin, "personOwnerId");
  fields(pin, `version accountKind publisherId sourceId revisionId digest${hasOwner ? " personOwnerId" : ""}`);
  if (hasOwner) id("person", pin.personOwnerId!);
  need(pin.version === "household-bank-route/v1" && (pin.accountKind === "checking" || pin.accountKind === "savings") &&
    [pin.publisherId, pin.sourceId, pin.revisionId].every(v => text(v)), "Invalid native BANK route pin");
  sha(pin.digest);
}

const monthAddress = "reference runId scenarioId ssa bank";
const ssaAddress = "paymentClaimId ssaPublisherId medicarePublisherId bankAccountId";
const bankAddress = "claimId expenseId source";

function eventProjection(event: Event): void {
  need(text(event.eventId, 2048), "Invalid native event identity");
  instant(event.eventAt);
  id("person", event.personId);
  id("account", event.bankAccountId);
}

export function nativeMonthInput(input: MedicareRouteNativeMonthInput, observation?: Observation, reconstruct = false): MedicareRouteNativeMonthInput {
  fields(input, reconstruct ? `version monthKey eventPlanDigest digest ${monthAddress}` : monthAddress);
  if (observation !== undefined) {
    fields(observation, "asOf dataCutoff");
    instant(observation.asOf); instant(observation.dataCutoff);
  }
  const { reference, runId, scenarioId } = input;
  fields(reference, "version publisherId sourceId revisionId digest historyDigest query");
  need([reference.publisherId, reference.sourceId, reference.revisionId].every(v => text(v)), "Invalid route reference identity");
  fields(reference.query, "householdId period asOf dataCutoff");
  fields(reference.query.period, "start endExclusive");
  id("household", reference.query.householdId);
  id("run", runId); id("scenario", scenarioId);
  if (reconstruct) {
    const descriptor = input as MedicareRouteMonthDescriptor;
    need(descriptor.version === "medicare-route-month/v1" && text(descriptor.monthKey), "Invalid native month version or key");
    sha(descriptor.digest); sha(descriptor.eventPlanDigest);
  }
  const ssa = records(input.ssa).map(address => {
    fields(address, reconstruct ? `${ssaAddress} eventId eventAt personId ssaOriginal medicareOriginal bankRoute` : ssaAddress);
    const { paymentClaimId, ssaPublisherId, medicarePublisherId, bankAccountId } = address;
    need(text(paymentClaimId, 2048) && text(ssaPublisherId) && text(medicarePublisherId), "Invalid SSA event address");
    id("account", bankAccountId);
    if (reconstruct) {
      const event = address as SsaDescriptor;
      eventProjection(event); publication(event.ssaOriginal); publication(event.medicareOriginal); bankPin(event.bankRoute);
    }
    return { paymentClaimId, ssaPublisherId, medicarePublisherId, bankAccountId };
  });
  const bank = records(input.bank).map(address => {
    fields(address, reconstruct ? `${bankAddress} eventId eventAt personId payerId bankAccountId physicalClaimId expenseDigest bankRoute` : bankAddress);
    const { claimId, expenseId, source } = address;
    need(text(claimId, 2048), "Invalid BANK Part claim address");
    id("expense", expenseId);
    fields(source, "version bank original beneficiary");
    fields(source.bank, "publisherId sourceId");
    fields(source.original, "version family publisherId sourceId revisionId digest");
    id("person", source.beneficiary);
    need(source.version === "household-expense-source/v1" && source.original.version === "household-economic-original/v1" &&
      source.original.family === "medicare" && [source.bank.publisherId, source.bank.sourceId, source.original.publisherId,
        source.original.sourceId, source.original.revisionId].every(v => text(v)) &&
      typeof source.original.digest === "string" && /^(sha256:)?[a-f0-9]{64}$/.test(source.original.digest),
    "Invalid Medicare expense source address");
    if (reconstruct) {
      const event = address as BankDescriptor;
      eventProjection(event); id("person", event.payerId); bankPin(event.bankRoute); sha(event.expenseDigest);
      need(text(event.physicalClaimId, 2048), "Invalid BANK physical claim identity");
    }
    return { claimId, expenseId, source };
  });
  return immutableConfiguration({ reference, runId, scenarioId, ssa, bank });
}

export function observeNativeMonth(input: MedicareRouteNativeMonthInput, source: MonthSource,
  observation?: Observation, claimed?: MedicareRouteMonthDescriptor) {
  const { reference, runId, scenarioId } = input;
  const { householdId, asOf, dataCutoff, period } = reference.query;
  for (const member of source.document.request.premiums.memberIds) id("person", member);
  for (const row of source.inventory.obligations) {
    if (row.route.kind === "BANK") id("account", row.route.accountId);
  }
  const current = immutableConfiguration(observation ?? { asOf, dataCutoff });
  const context = (personId: string, bankAccountId: string, direction: HouseholdBankEventContext["direction"],
    eventId: string, date: string): HouseholdBankEventContext => immutableConfiguration({
    householdId: domainId("household", householdId), personId: domainId("person", personId),
    runId, bankAccountId: domainId("account", bankAccountId), direction, eventId,
    eventAt: instant(`${date}T00:00:00.000Z`), asOf, dataCutoff,
  });
  const awards = new Map(source.inventory.ssaInstallments.map(row => [row.paymentClaimId, row]));
  const bankClaims = new Map(source.inventory.obligations.flatMap(row => row.route.kind === "BANK" && !row.zero ? [[row.claimId, row] as const] : []));
  const obligations = new Map(source.obligations.map(row => [row.claimId, row]));
  const memberRows = new Map<string, MedicareObligation[]>();
  const memberLegal = new Map<string, MedicareBankIrmaaObservation[]>();
  for (const row of source.obligations) {
    const rows = memberRows.get(row.personId) ?? [];
    rows.push(row);
    memberRows.set(row.personId, rows);
  }
  for (const entry of source.legal) {
    const personId = entry.pin.query.personId;
    const entries = memberLegal.get(personId) ?? [];
    entries.push(entry);
    memberLegal.set(personId, entries);
  }
  need(input.ssa.length === awards.size && input.bank.length === bankClaims.size, "Exact native event address set required");
  const ssa = input.ssa.map(address => {
    const row = awards.get(address.paymentClaimId);
    const admitted = row && source.payments.get(row.awardId);
    need(row !== undefined && admitted !== undefined, "Duplicate or foreign native SSA address");
    awards.delete(address.paymentClaimId);
    const c = context(row.recipientPersonId, address.bankAccountId, "credit", `ssa-medicare:${row.paymentClaimId}`, row.collectionAt);
    const observed = observeNativeMixedSsaEvent({ context: c, ssaPublisherId: address.ssaPublisherId,
      medicarePublisherId: address.medicarePublisherId, expected: admitted.payment, ssaPin: admitted.pin,
      request: source.document.request, rows: memberRows.get(row.recipientPersonId) ?? [],
      legal: memberLegal.get(row.recipientPersonId) ?? [] }, current);
    const descriptor: SsaDescriptor = { ...address, eventId: c.eventId, eventAt: c.eventAt, personId: c.personId,
      ssaOriginal: observed.ssa, medicareOriginal: observed.medicare, bankRoute: observed.bankRoute };
    return { ...observed, descriptor };
  });
  const bank = input.bank.map(address => {
    const row = bankClaims.get(address.claimId), expected = obligations.get(address.claimId);
    need(row !== undefined && row.route.kind === "BANK" && expected !== undefined, "Duplicate or foreign native BANK address");
    bankClaims.delete(address.claimId);
    const physicalClaimId = `obligation:recognition:expense:${address.expenseId}:${row.collectionAt}T00:00:00.000Z`;
    const c = context(row.payerId, row.route.accountId, "debit", `settlement:${physicalClaimId}`, row.collectionAt);
    const observed = observeNativeMixedBankEvent({ context: c, scenarioId, expenseId: address.expenseId, source: address.source,
      legal: memberLegal.get(row.personId) ?? [], expected }, current);
    const descriptor: BankDescriptor = { ...address, eventId: c.eventId, eventAt: c.eventAt,
      personId: observed.expectedExpense.witness.beneficiary,
      payerId: c.personId, bankAccountId: c.bankAccountId, physicalClaimId: observed.expectedExpense.claimId, expenseDigest: observed.expenseDigest,
      bankRoute: observed.bankRoute };
    return { ...observed, candidate: { context: c, confirmation: observed.confirmation }, descriptor };
  });
  const plan: MedicareRouteEventPlan = bindMedicareRouteEvents({ reference, runId, request: source.document.request,
    ssa: ssa.map(entry => entry.candidate), bank: bank.map(entry => entry.candidate) }, source,
    new Map(ssa.map(entry => [entry.descriptor.eventId, entry.expectedPayment.payable.taxWithholding])));
  const preparedCredits = new Map(ssa.map(entry => [entry.descriptor.eventId, entry.conditional]));
  for (const event of plan.ssa) {
    const prepared = preparedCredits.get(event.eventId);
    need(prepared !== undefined && prepared.deductionAmount.equals(event.conditionalDeduction) &&
      prepared.conditionalNetPayable.equals(event.conditionalNet), "Native SSA batch differs from the conditional event plan");
  }
  const ordered = <T extends Event>(events: readonly { readonly descriptor: T }[]): T[] =>
    events.map(entry => entry.descriptor).sort((a, b) => a.eventAt < b.eventAt ? -1 : a.eventAt > b.eventAt ? 1 :
      a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0);
  const facts = { version: "medicare-route-month/v1" as const, monthKey: JSON.stringify(["medicare-month", householdId, period.start]),
    reference, runId, scenarioId, eventPlanDigest: plan.digest, ssa: ordered(ssa), bank: ordered(bank) };
  const descriptor = immutableConfiguration({ ...facts,
    digest: irmaaOriginalDigest({ domain: facts.version, orderedDescriptor: canonicalSerialize(facts) }) });
  need(claimed === undefined || matchesCapturedSourceData(descriptor, claimed),
    "Historical native Medicare month descriptor differs from independent reconstruction");
  const monthKey = descriptor.monthKey;
  const due = { version: "medicare-route-due/v1", monthKey } as const;
  const midnight = (date: string) => instant(`${date}T00:00:00.000Z`);
  const exclusions = new Map<string, typeof plan.excluded[number][]>();
  for (const row of plan.excluded) {
    const member = exclusions.get(row.personId) ?? [];
    member.push(row);
    exclusions.set(row.personId, member);
  }
  const expected: MedicareRouteDueExpectation[] = [
    ...source.document.request.inventories.map((inventory): MedicareRouteDueExpectation => {
      const nonpayment = source.inventory.ssaNonpayments?.find(row => row.personId === inventory.personId);
      return ({
      key: medicareRouteInventoryKey(householdId, inventory.personId, period.start),
      record: { ...due, kind: "inventory", eventAt: midnight(inventory.eventAt),
        personId: domainId("person", inventory.personId),
        inventoryDigest: irmaaOriginalDigest({ domain: "medicare-route-member-inventory/v1", inventory }),
        ...(nonpayment === undefined ? {} : { ssaNonpayment: { coverage: nonpayment.coverage, evidenceDigest: nonpayment.evidenceDigest,
          ...(nonpayment.paymentClaimId === undefined ? {} : { paymentClaimId: nonpayment.paymentClaimId }) } }),
        excluded: (exclusions.get(inventory.personId) ?? []).map(({ part, reason, sourceId }) => ({ part, reason, sourceId })) },
    }); }),
    ...plan.zero.map((row): MedicareRouteDueExpectation => ({
      key: row.claimId, record: { ...due, kind: "zero", eventAt: midnight(row.collectionAt),
        claimId: claimId(row.claimId), evidenceDigest: irmaaOriginalDigest({ domain: "medicare-route-zero/v1", row }) },
    })),
    ...ssa.map(({ descriptor: event, expectedPayment, conditional }): MedicareRouteDueExpectation => ({
      key: event.paymentClaimId, kind: "ssa", eventAt: event.eventAt, payment: expectedPayment,
      net: conditional.conditionalNetPayable, positivePartClaimIds: expectedPayment.requests.map(r => r.claim.id).sort(),
    })),
    ...bank.map(({ descriptor: event, expectedExpense, candidate, bankRoute }): MedicareRouteDueExpectation => {
      const { confirmation, context } = candidate;
      const { binding } = medicareBankStreamLineage(orderMedicareBankFacts(confirmation));
      return {
        key: event.claimId, kind: "bank", eventAt: event.eventAt, expense: expectedExpense,
        context, route: bankRoute, payableId: confirmation.payable.liabilityId,
        amount: confirmation.obligation.memberObligation, recurrenceId: confirmation.primitiveIds.recurrence,
        fundingPolicy: createFundingPolicy({ id: fundingPolicyId(binding),
          orderedSources: [{ kind: "cash_account", accountId: context.bankAccountId }],
          allowPartial: false, insufficientFundsBehavior: "unfunded" }),
      };
    }),
  ];
  const checks = [...ssa, ...bank].map(entry => entry.verify);
  const verifyRoute = source.verify;
  const verify = () => {
    for (const check of checks) check();
    verifyRoute();
  };
  const expenseLineage = Object.freeze([...new Set([
    ...source.document.request.premiums.coverages.flatMap(coverage => [coverage.id, coverage.quote.quoteId]),
    ...source.obligations.flatMap(obligation => [obligation.claimId, `d2:medicare-bank-key:${obligation.claimId}`]),
  ])]);
  return Object.freeze({ descriptor, plan, verify, expected: immutableConfiguration(expected), expenseLineage });
}
