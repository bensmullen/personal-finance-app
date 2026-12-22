import { domainId } from "../../../identity/index.js";
import { registerFixedIncomePostingAuthority, type AuthoritativeState, type HouseholdBankEventContext, type HouseholdBankRoutePin } from "../../../state/index.js";
import { civilDate, instant, type CivilDate } from "../../../time/index.js";
import { Money, USD, money } from "../../../values/index.js";
import { qualifyHouseholdBankRoute } from "../integration/householdBank/index.js";
import { immutableConfiguration } from "../../r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../../run.js";
import { bindTipsOriginalForSettlement, type TipsOriginalBinding, type TipsOriginalProviders,
  type TipsOriginalRole } from "./tips/originalBinding/index.js";
import type { TipsConditionalOccurrence } from "./tips/sourceBinding/index.js";
import { bindSeriesEESources, eeOriginalIdentity, eeRequestDigest, type EEBinding,
  type EEConditionalOccurrence, type EELookup } from "./seriesEE/sourceBinding/index.js";
import type { EELot } from "./seriesEE/index.js";

/** Portable addresses contain no original issuer, CPI, legal or history books. */
export type FixedIncomeRunScope = Pick<RunContext,
  "runId" | "scenarioId" | "asOf" | "dataCutoff" | "simulationStart" | "simulationEnd">;
export interface FixedIncomeLotIdentity {
  readonly householdId: string;
  readonly personId: string;
  readonly wrapperId: string;
  readonly holdingId: string;
  readonly lotId: string;
  readonly basisId: string;
}
export type EESettlementAddress = Omit<EEBinding, "identity"> & {
  readonly identity: FixedIncomeLotIdentity & Pick<EELot, "bondId" | "issueMonth" | "purchaseDate">;
};
interface BankAddress { readonly publisherId: string; readonly sourceId: string }
export type FixedIncomeSelection = (
  | { readonly family: "tips"; readonly binding: TipsOriginalBinding }
  | { readonly family: "series_ee"; readonly publisherId: string; readonly binding: EESettlementAddress }
) & { readonly bank?: BankAddress };

const tipsRoles: readonly TipsOriginalRole[] = ["security", "terms", "ownership", "basis", "funding", "cpi", "law", "history"];
const tipsPublishers = new Map<string, TipsOriginalProviders>();
const eePublishers = new Map<string, EELookup>();
const token = (value: string): boolean => typeof value === "string" && value.trim().length > 0;
const same = (a: unknown, b: unknown): boolean => canonicalSerialize(a) === canonicalSerialize(b);

/** Independently installed composition-root capabilities, never restored from
 * request pins or from a replay archive. Security identifies the cohort, but
 * the original binder authenticates every role independently. */
export function registerFixedIncomeTipsPublishers(providers: TipsOriginalProviders): void {
  const entries = tipsRoles.map(role => providers[role]);
  if (tipsRoles.some((role, index) => entries[index]?.authority !== role || !token(entries[index]!.producerId)) ||
      new Set(entries.map(provider => provider!.producerId)).size !== tipsRoles.length ||
      new Set(entries.map(provider => provider!.read)).size !== tipsRoles.length ||
      entries.some(provider => typeof provider!.read !== "function")) throw new Error("FIXED_INCOME_TIPS_PUBLISHERS_INVALID");
  const security = providers.security!.producerId;
  if (tipsPublishers.has(security)) throw new Error("FIXED_INCOME_TIPS_PUBLISHERS_DUPLICATE");
  const snapshot = Object.fromEntries(tipsRoles.map(role => {
    const provider = providers[role]!;
    return [role, Object.freeze({ authority: role, producerId: provider.producerId, read: provider.read.bind(provider) })];
  })) as TipsOriginalProviders;
  tipsPublishers.set(security, Object.freeze(snapshot));
}

export function registerFixedIncomeEEPublisher(publisherId: string, read: EELookup): void {
  if (!token(publisherId) || typeof read !== "function" || eePublishers.has(publisherId))
    throw new Error("FIXED_INCOME_EE_PUBLISHER_INVALID_OR_DUPLICATE");
  eePublishers.set(publisherId, read);
}

type TipsEconomic = TipsConditionalOccurrence["economics"][number];
type EEEconomic = EEConditionalOccurrence["summary"];
export interface FixedIncomeEffect {
  readonly kind: TipsEconomic["kind"] | EEConditionalOccurrence["kind"];
  readonly operationId: string;
  readonly claimId: string;
  readonly grossAmount: Money;
  readonly cashDelta: Money;
  readonly assetDelta: Money;
  readonly basisDelta: Money;
  readonly netWorthDelta: Money;
  readonly recognitionFacts: TipsEconomic["recognitionFacts"] | EEEconomic["recognitionFacts"];
  readonly taxCharacter: TipsEconomic["taxCharacter"] | EEConditionalOccurrence["taxCharacter"];
}
export interface FixedIncomeCoverage {
  readonly affectedOutput: string;
  readonly coverage: "complete" | "incomplete" | "not_applicable";
  readonly diagnosticCode: string | null;
  readonly missingFacts: readonly string[];
  readonly ruleSnapshotId: string | null;
}
export interface QualifiedFixedIncomeEvent {
  readonly version: "fixed-income-qualified-event/v1";
  readonly family: FixedIncomeSelection["family"];
  readonly identity: FixedIncomeLotIdentity;
  readonly instrumentId: string;
  readonly securityId?: string;
  readonly purchaseDate: CivilDate;
  readonly fundingAccountId: string;
  readonly destinationAccountId: string;
  readonly openingAt: CivilDate;
  readonly openingValue: Money;
  readonly openingBasis: Money | null;
  readonly previouslyRecognizedFederalInterest?: Money | null;
  readonly election?: EELot["opening"]["election"];
  readonly stateJurisdiction: string;
  readonly localJurisdiction?: string;
  readonly taxBucket: "taxable" | "tax_deferred" | "unknown";
  readonly occurrenceId: string;
  readonly effectiveAt: CivilDate;
  readonly effects: readonly FixedIncomeEffect[];
  readonly coverage: readonly FixedIncomeCoverage[];
  /** Only a positive physical credit needs BANK permission. */
  readonly bank?: { readonly context: HouseholdBankEventContext; readonly pin: HouseholdBankRoutePin };
}
export type FixedIncomeQualification = { readonly status: "qualified"; readonly event: QualifiedFixedIncomeEvent }
  | { readonly status: "incomplete"; readonly occurrenceId: string; readonly code: string;
      readonly coverage: readonly FixedIncomeCoverage[] };

class NotAdmitted extends Error {}
function requireFact(ok: unknown, code: string): asserts ok {
  if (!ok) throw new NotAdmitted(code);
}
function identityOf(lot: FixedIncomeLotIdentity): FixedIncomeLotIdentity {
  return { householdId: lot.householdId, personId: lot.personId, wrapperId: lot.wrapperId,
    holdingId: lot.holdingId, lotId: lot.lotId, basisId: lot.basisId };
}
function eventAddress(selection: FixedIncomeSelection) {
  const { binding } = selection;
  return selection.family === "tips" ? selection.binding.event : selection.binding;
}
function checkRun(selection: FixedIncomeSelection, run: FixedIncomeRunScope): void {
  const event = eventAddress(selection);
  const opening = instant(`${civilDate(event.period.start)}T00:00:00.000Z`);
  const at = instant(`${civilDate(event.effectiveAt)}T00:00:00.000Z`);
  const known = instant(`${civilDate(event.knownAt)}T00:00:00.000Z`);
  civilDate(event.period.endExclusive);
  for (const value of [run.asOf, run.dataCutoff, run.simulationStart, run.simulationEnd]) instant(value);
  requireFact(token(run.runId) && token(run.scenarioId) && run.dataCutoff <= run.asOf && run.simulationStart < run.simulationEnd &&
    run.simulationStart <= opening && opening < at && at < run.simulationEnd && at <= known && known <= run.dataCutoff &&
    event.effectiveAt < event.period.endExclusive, "FIXED_INCOME_RUN_BOUNDARY_MISMATCH");
  requireFact(Object.values(identityOf(selection.binding.identity)).every(token) && token(event.occurrenceId), "FIXED_INCOME_IDENTITY_INVALID");
  // Issuer lot, issue and claim identifiers remain publisher-scoped strings.
  // The addresses that resolve in canonical household state must be UUIDs.
  const { householdId, personId, wrapperId, holdingId } = selection.binding.identity;
  try {
    requireFact(domainId("household", householdId) === householdId && domainId("person", personId) === personId &&
      domainId("account", wrapperId) === wrapperId && domainId("position", holdingId) === holdingId &&
      domainId("run", run.runId) === run.runId && domainId("scenario", run.scenarioId) === run.scenarioId,
    "FIXED_INCOME_IDENTITY_INVALID");
  } catch { throw new NotAdmitted("FIXED_INCOME_IDENTITY_INVALID"); }
}

const compactEffect = (effect: FixedIncomeEffect): FixedIncomeEffect => ({
  kind: effect.kind, operationId: effect.operationId, claimId: effect.claimId, grossAmount: effect.grossAmount,
  cashDelta: effect.cashDelta, assetDelta: effect.assetDelta, basisDelta: effect.basisDelta, netWorthDelta: effect.netWorthDelta,
  recognitionFacts: effect.recognitionFacts, taxCharacter: effect.taxCharacter,
});
function checkAmounts(effects: readonly FixedIncomeEffect[]): void {
  const cent = (amount: Money) => amount instanceof Money && amount.currency.equals(USD) && amount.amount.fitsScale(2);
  requireFact(effects.length > 0 && new Set(effects.map(effect => effect.operationId)).size === effects.length &&
    new Set(effects.map(effect => effect.claimId)).size === effects.length, "FIXED_INCOME_DUPLICATE_EFFECT");
  for (const effect of effects) {
    requireFact([effect.grossAmount, effect.cashDelta, effect.assetDelta, effect.basisDelta, effect.netWorthDelta].every(cent) &&
      !effect.cashDelta.isNegative() && effect.netWorthDelta.equals(effect.cashDelta.plus(effect.assetDelta)) &&
      effect.recognitionFacts.every(row => cent(row.amount)) &&
      effect.netWorthDelta.equals(effect.recognitionFacts.reduce((sum, row) => sum.plus(row.amount), money("0"))),
    "FIXED_INCOME_ECONOMIC_RECONCILIATION_FAILED");
  }
}

type EventFacts = Omit<QualifiedFixedIncomeEvent, "version" | "family" | "occurrenceId" | "effectiveAt" | "bank">;
type Observation = { readonly facts: EventFacts } | { readonly code: string; readonly coverage: readonly FixedIncomeCoverage[] };
function observeTips(selection: Extract<FixedIncomeSelection, { family: "tips" }>): Observation {
  const binding = selection.binding;
  const providers = tipsPublishers.get(binding.originals.security.producerId);
  requireFact(providers !== undefined, "FIXED_INCOME_TIPS_PUBLISHER_REQUIRED");
  const { result, lot } = bindTipsOriginalForSettlement(binding, providers);
  const occurrence = result.occurrences[0];
  if (!occurrence || !lot) return { code: result.diagnostics[0]?.code ?? "FIXED_INCOME_TIPS_INCOMPLETE",
    coverage: result.diagnostics[0]?.outputs ?? [] };
  // An incomplete coupon or maturity must not be silently passed over by a
  // subsequent opening. The event must first reconcile its complete economics.
  if (occurrence.coverage.some(row => ["indexation", "basis", "computed_coupon", "maturity"].includes(row.affectedOutput) && row.coverage === "incomplete"))
    return { code: "FIXED_INCOME_TIPS_ECONOMICS_INCOMPLETE", coverage: occurrence.coverage };
  // The binder's proposal dependencies govern the atomic writer's order.
  // In particular, coupon and maturity use principal after CPI indexation.
  // Validate that order before compacting away the proposal dependencies.
  const indexation = occurrence.economics.find(effect => effect.kind === "indexation");
  const preceding = new Set<string>();
  for (const effect of occurrence.economics) {
    requireFact(effect.dependsOn.every(id => preceding.has(id)) &&
      (effect.kind === "indexation" || indexation !== undefined && effect.dependsOn.includes(indexation.operationId)),
    "FIXED_INCOME_TIPS_CAUSAL_ORDER_MISMATCH");
    preceding.add(effect.operationId);
  }
  return { facts: { identity: identityOf(occurrence.identity), instrumentId: occurrence.identity.issueId, securityId: occurrence.identity.securityId,
    purchaseDate: lot.purchaseDate, fundingAccountId: lot.fundingAccountId, destinationAccountId: lot.destination.accountId,
    openingAt: lot.opening.at, openingValue: lot.opening.carrying, openingBasis: lot.opening.basis,
    stateJurisdiction: lot.stateJurisdiction, taxBucket: lot.taxBucket, effects: occurrence.economics.map(compactEffect),
    coverage: occurrence.coverage } };
}

function observeEE(selection: Extract<FixedIncomeSelection, { family: "series_ee" }>): Observation {
  const lookup = eePublishers.get(selection.publisherId);
  requireFact(lookup !== undefined, "FIXED_INCOME_EE_PUBLISHER_REQUIRED");
  const binding = selection.binding;
  const original = immutableConfiguration(lookup(binding.sourceId));
  requireFact(original?.status === "active", "FIXED_INCOME_EE_ORIGINAL_UNAVAILABLE");
  requireFact(original.sourceId === binding.sourceId && original.version === binding.sourceVersion &&
    eeRequestDigest(original.request) === binding.digest, "FIXED_INCOME_EE_ORIGINAL_CHANGED");
  const lot = original.request.lot;
  const address = { ...identityOf(lot), bondId: lot.bondId, issueMonth: lot.issueMonth, purchaseDate: lot.purchaseDate };
  requireFact(same(binding.identity, address), "FIXED_INCOME_EE_IDENTITY_MISMATCH");
  // The complete identity (including Money and vintage facts) is obtained
  // from the independently pinned original. The v1 binder independently reads
  // and checks that original again before and after its existing evaluator.
  const evaluated = bindSeriesEESources([{ ...binding, identity: eeOriginalIdentity(lot) }], lookup);
  const occurrence = evaluated.occurrences[0];
  if (!occurrence) return { code: evaluated.diagnostics[0]?.code ?? "FIXED_INCOME_EE_INCOMPLETE",
    coverage: evaluated.diagnostics[0]?.outputs ?? [] };
  return { facts: { identity: identityOf(lot), instrumentId: lot.bondId, purchaseDate: lot.purchaseDate,
    fundingAccountId: lot.fundingAccountId, destinationAccountId: lot.destination.accountId,
    openingAt: lot.opening.at, openingValue: lot.opening.carrying, openingBasis: lot.opening.purchaseBasis,
    previouslyRecognizedFederalInterest: lot.opening.recognizedFederalInterest, election: lot.opening.election,
    stateJurisdiction: lot.stateJurisdiction, localJurisdiction: lot.localJurisdiction, taxBucket: lot.taxBucket,
    effects: [compactEffect({ ...occurrence.summary, kind: occurrence.kind, operationId: occurrence.operationId,
      claimId: occurrence.claimId, taxCharacter: occurrence.taxCharacter })], coverage: occurrence.coverage } };
}

/** Observe a single addressed event. A successful response is qualification
 * for the named run, not a committed posting or a portable source authority. */
export function qualifyFixedIncomeEvent(raw: FixedIncomeSelection, run: FixedIncomeRunScope): FixedIncomeQualification {
  const selection = immutableConfiguration(raw);
  const event = eventAddress(selection);
  const incomplete = (code: string, coverage: readonly FixedIncomeCoverage[] = []): FixedIncomeQualification =>
    immutableConfiguration({ status: "incomplete", occurrenceId: event.occurrenceId, code, coverage });
  try {
    checkRun(selection, run);
    const observed = selection.family === "tips" ? observeTips(selection) : observeEE(selection);
    if (!("facts" in observed)) return incomplete(observed.code, observed.coverage);
    const facts = observed.facts;
    requireFact(facts.openingAt === event.period.start && instant(`${facts.purchaseDate}T00:00:00.000Z`) <= run.simulationStart,
      "FIXED_INCOME_UNFUNDED_ACQUISITION_OR_OPENING");
    requireFact(same(facts.identity, identityOf(selection.binding.identity)), "FIXED_INCOME_IDENTITY_MISMATCH");
    checkAmounts(facts.effects);
    let bank: QualifiedFixedIncomeEvent["bank"];
    if (facts.effects.some(effect => effect.cashDelta.isPositive())) {
      const address = selection.bank;
      requireFact(address !== undefined && token(address.publisherId) && token(address.sourceId) &&
        (selection.family === "tips" ? Object.values(selection.binding.originals).every(pin => pin.producerId !== address.publisherId)
          : selection.publisherId !== address.publisherId), "FIXED_INCOME_INDEPENDENT_BANK_REQUIRED");
      const context: HouseholdBankEventContext = { runId: run.runId, asOf: run.asOf, dataCutoff: run.dataCutoff,
        householdId: domainId("household", facts.identity.householdId), personId: domainId("person", facts.identity.personId),
        bankAccountId: domainId("account", facts.destinationAccountId), direction: "credit", eventId: event.occurrenceId,
        eventAt: instant(`${event.effectiveAt}T00:00:00.000Z`), fixedIncomeRun: { scenarioId: run.scenarioId,
          start: run.simulationStart, end: run.simulationEnd } };
      try { bank = { context, pin: qualifyHouseholdBankRoute(address.publisherId, address.sourceId, context) }; }
      catch { return incomplete("FIXED_INCOME_BANK_NOT_ADMITTED", facts.coverage); }
    }
    return immutableConfiguration({ status: "qualified", event: { ...facts, family: selection.family,
      version: "fixed-income-qualified-event/v1", occurrenceId: event.occurrenceId, effectiveAt: event.effectiveAt,
      ...(bank === undefined ? {} : { bank }) } });
  } catch (error) {
    return incomplete(error instanceof NotAdmitted ? error.message : "FIXED_INCOME_ORIGINAL_NOT_ADMITTED");
  }
}

/** Candidate-local check shared by the physical writer and compiler.
 * Neither the issuer opening nor a model balance can substitute for the actual
 * canonical position and owner. No writes occur here. */
export function assertFixedIncomeEventPosition(event: QualifiedFixedIncomeEvent, state: AuthoritativeState): void {
  const { identity } = event;
  const account = state.accounts[identity.wrapperId];
  const position = state.positions[identity.holdingId];
  const lot = position?.fixedIncome;
  requireFact(account?.kind === "brokerage" && event.taxBucket !== "tax_deferred" && account.ownerId === identity.personId && position?.accountId === identity.wrapperId &&
    position.quantity.amount.equals(money("1").amount) && position.carryingValue.equals(event.openingValue) &&
    position.price.equals(event.openingValue), "FIXED_INCOME_POSITION_OR_OWNER_MISMATCH");
  requireFact(lot !== undefined && lot.family === event.family && lot.householdId === identity.householdId &&
    lot.instrumentId === event.instrumentId && lot.securityId === event.securityId && lot.lotId === identity.lotId && lot.basisId === identity.basisId &&
    lot.at === event.openingAt && same(lot.basis, event.openingBasis) &&
    (event.family !== "series_ee" || (same(lot.previouslyRecognizedFederalInterest, event.previouslyRecognizedFederalInterest) &&
      lot.election === event.election)), "FIXED_INCOME_LOT_OR_BASIS_MISMATCH");
  requireFact(!Object.values(state.positions).some(other => other.id !== position.id && other.fixedIncome !== undefined &&
    other.fixedIncome.householdId === identity.householdId &&
    (other.fixedIncome.lotId === identity.lotId || other.fixedIncome.basisId === identity.basisId)),
    "FIXED_INCOME_DUPLICATE_LOT_OR_BASIS");
  if (event.bank !== undefined) {
    const { context, pin } = event.bank;
    const destination = state.accounts[context.bankAccountId];
    requireFact(destination?.kind === pin.accountKind && destination.ownerId === (pin.personOwnerId ?? identity.householdId) &&
      destination.cash.currency.equals(USD), "FIXED_INCOME_BANK_OWNER_MISMATCH");
  }
}

registerFixedIncomePostingAuthority({ qualify: qualifyFixedIncomeEvent, assertPosition: assertFixedIncomeEventPosition });
