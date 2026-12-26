import { failValidation } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { applyIraConversionAtomically, registerHouseholdCallbackOwner, registerIraConversionAuthority,
  type D2SettlementSourceContext, type IraConversionObservation, type IraConversionPosting } from "../../../../state/index.js";
import { civilDate, instant, type Instant } from "../../../../time/index.js";
import { Money } from "../../../../values/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { iraCapacityWorkOwner, markIraCapacityWork, type HouseholdWorkDescriptor } from "../../../intraperiodScheduler.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { qualifyRegularIraBankRoute } from "../householdBank/index.js";
import { conversionRoles, iraConversionSelection, type ConversionOriginalPin, type ConversionRole, type IraConversionSelection } from "./iraConversionSelection.js";

interface ConversionPayloads {
  readonly custody: { readonly sourceOwnerId: string; readonly destinationOwnerId: string; readonly sourceFamily: IraConversionSelection["sourceFamily"];
    readonly bankKind?: "checking" | "savings";
    readonly destinationFamily: "roth_ira" | "traditional_ira"; readonly sourceCashBefore: Money; readonly destinationCashBefore: Money; readonly cash: "settled_unencumbered" };
  readonly instruction: { readonly authorizationId: string; readonly claimId: string; readonly gross: Money; readonly withholding: Money;
    readonly route: "direct_trustee" | "own_bank_to_traditional_ira"; readonly signedBy: string };
  readonly permission: { readonly permission: "permitted" | "denied"; readonly ruleId: string; readonly route: "direct_trustee" | "own_bank_to_traditional_ira";
    readonly rolloverTreatment?: "preserve_person_year_traditional_ira_basis";
    readonly regularCapacity?: { readonly treatment: "nondeductible"; readonly maximum: Money } |
      { readonly treatment: "partially_deductible"; readonly maximum: Money; readonly deductibleAmount: Money } };
  readonly history: { readonly coverage: "complete_person_year_conversion_usage" | "complete_person_year_traditional_rollovers" | "complete_person_year_regular_ira_usage";
    readonly regularUsage?: IraConversionObservation["regularUsage"];
    readonly rows: IraConversionObservation["history"] };
  readonly compensation: { readonly coverage: "complete_person_year_eligible_compensation"; readonly maximum: Money;
    readonly used: Money; readonly ruleSnapshotId: string };
}
type OriginalRole = ConversionRole | "compensation";
type ConversionScope = Omit<IraConversionSelection, "originals" | "compensationOriginal" | "bankFunding"> & IraConversionPosting["run"];
export interface IraConversionOriginal<K extends OriginalRole> {
  readonly role: K;
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly scope: ConversionScope;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
  readonly status: "active" | "withdrawn";
  readonly payload: ConversionPayloads[K];
}
/** Host-owned role readers authenticate each original and its current revision
 * inventory. A transported pin can only select a publication. */
export type IraConversionPorts = { readonly [K in OriginalRole]?: (pin: ConversionOriginalPin, scope: ConversionScope,
  observation: D2SettlementSourceContext) => { readonly original: IraConversionOriginal<K>; readonly checkedAt: Instant;
    readonly completeThrough: Instant } | undefined };
export const iraConversionDigest = <K extends OriginalRole>(original: IraConversionOriginal<K>): string =>
  `ira-conversion-original/v1:sha256:${sha256(canonicalSerialize(original))}`;

let ports: IraConversionPorts | undefined;
export function registerIraConversionOriginals(originals: IraConversionPorts): void {
  if (ports !== undefined) throw new Error("IRA_CONVERSION_ORIGINALS_DUPLICATE");
  ports = Object.freeze({ ...originals });
  registerIraConversionAuthority(qualifyIraConversion);
}

function fail(code: string, message: string): never {
  return failValidation({ severity: "error", code, entityType: "ira_conversion_original", message });
}
const id = (value: string): boolean => typeof value === "string" && value.trim().length > 0 && value.length <= 200;

export function qualifyIraConversion(input: IraConversionSelection, run: IraConversionPosting["run"],
  observation: D2SettlementSourceContext = run): IraConversionObservation {
  const selection = iraConversionSelection(input), { originals, compensationOriginal, bankFunding, ...event } = selection;
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = run;
  const receiptRun = { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd };
  const scope = immutableConfiguration({ ...event, ...receiptRun });
  const at = instant(`${selection.effectiveAt}T00:00:00.000Z`);
  if (selection.scenarioId !== scenarioId || at < simulationStart || at >= simulationEnd || at > dataCutoff || dataCutoff > asOf ||
      asOf > observation.asOf || dataCutoff > observation.dataCutoff || observation.dataCutoff > observation.asOf)
    fail("IRA_CONVERSION_SCOPE_MISMATCH", "The direct conversion must belong to the admitted run, ownership and observation window.");
  const read = <K extends OriginalRole>(role: K, pin: ConversionOriginalPin | undefined): IraConversionOriginal<K> | undefined => {
    if (pin === undefined) return undefined;
    const current = ports?.[role]?.(pin, scope, observation);
    if (!current || current.checkedAt !== observation.asOf || current.completeThrough !== observation.dataCutoff) return undefined;
    const o = immutableConfiguration(current.original);
    return o.role === role && o.status === "active" && o.publisherId === pin.publisherId && o.sourceId === pin.sourceId &&
      o.revisionId === pin.revisionId && instant(o.publishedAt) <= instant(o.knownAt) && o.knownAt <= dataCutoff &&
      canonicalSerialize(o.scope) === canonicalSerialize(scope) && iraConversionDigest(o) === pin.digest ? o : undefined;
  };
  const readSafe = <K extends OriginalRole>(role: K, pin: ConversionOriginalPin | undefined) => {
    try { return read(role, pin); } catch { return undefined; }
  };
  const custody = readSafe("custody", originals.custody)?.payload, order = readSafe("instruction", originals.instruction)?.payload;
  const permission = readSafe("permission", originals.permission)?.payload, history = readSafe("history", originals.history)?.payload;
  const required = conversionRoles.filter((_, index) => ![custody, order, permission, history][index]);
  if (!custody || !order || !permission || !history)
    fail("IRA_CONVERSION_ORIGINAL_INCOMPLETE", `The conversion requires independently authenticated originals for ${required.join(", ")}.`);
  const rollover = selection.movement === "direct_traditional_rollover";
  const regular = selection.movement === "nondeductible_regular_contribution";
  const route = regular ? "own_bank_to_traditional_ira" : "direct_trustee";
  const exact = (value: Money): boolean => value instanceof Money && !value.isNegative() && value.currency.equals(order.gross.currency) &&
    value.amount.fitsScale(value.currency.minorUnitScale);
  if (custody.sourceOwnerId !== selection.personId || custody.destinationOwnerId !== selection.personId || custody.sourceFamily !== selection.sourceFamily ||
      custody.destinationFamily !== (rollover || regular ? "traditional_ira" : "roth_ira") || custody.cash !== "settled_unencumbered" || !id(order.authorizationId) || !id(order.claimId) ||
      order.authorizationId === order.claimId || order.signedBy !== originals.instruction.publisherId || order.route !== route ||
      permission.permission !== "permitted" || permission.route !== route || !id(permission.ruleId) ||
      permission.rolloverTreatment !== (rollover ? "preserve_person_year_traditional_ira_basis" : undefined) ||
      ![order.gross, order.withholding, custody.sourceCashBefore, custody.destinationCashBefore].every(exact) ||
      !order.gross.isPositive() || !order.withholding.isZero() || order.gross.compare(custody.sourceCashBefore) > 0)
    fail("IRA_CONVERSION_AUTHORIZATION_INCOMPLETE", "The independent originals must authorize the exact direct liquid IRA movement and its tax treatment with zero withholding.");
  const identities = history.rows.flatMap(row => [row.operationId, row.claimId, row.authorizationId]);
  const coverage = regular ? "complete_person_year_regular_ira_usage" : rollover ? "complete_person_year_traditional_rollovers" : "complete_person_year_conversion_usage";
  if (history.coverage !== coverage || history.rows.length > 10_000 ||
      !identities.every(id) || new Set(identities).size !== identities.length ||
      [event.operationId, order.claimId, order.authorizationId].some(value => identities.includes(value)) ||
      history.rows.some(row => !exact(row.gross) || !row.gross.isPositive() || !id(row.sourceAccountId) || !id(row.destinationAccountId)))
    fail("IRA_CONVERSION_HISTORY_INCOMPLETE", "The source must confirm complete nonreplayed person-year conversion usage.");
  let regularCapacity: IraConversionPosting["regularCapacity"];
  if (regular) {
    const { bankKind } = custody, law = permission.regularCapacity, usage = history.regularUsage;
    const compensation = readSafe("compensation", compensationOriginal)?.payload;
    if ((bankKind !== "checking" && bankKind !== "savings") ||
        (law?.treatment !== "nondeductible" && law?.treatment !== "partially_deductible") || !usage || usage.length > 10_000 ||
        history.rows.length !== 0 || compensation?.coverage !== "complete_person_year_eligible_compensation" ||
        !id(compensation.ruleSnapshotId) || ![law.maximum, compensation.maximum, compensation.used].every(exact) ||
        new Set(usage.map(row => row.operationId)).size !== usage.length || usage.some(row => !id(row.operationId) || row.operationId === event.operationId ||
          !id(row.accountId) || civilDate(row.effectiveAt).slice(0, 4) !== event.effectiveAt.slice(0, 4) || row.effectiveAt > event.effectiveAt ||
          !["traditional_ira", "roth_ira", "education_529_roth_transfer"].includes(row.character) || !exact(row.amount) || !row.amount.isPositive()))
      fail("IRA_REGULAR_CAPACITY_ORIGINAL_INCOMPLETE", "The contribution requires exact owned BANK funding, effective nondeductible law, complete person-year IRA use and independent eligible compensation and usage.");
    const deductibleAmount = law.treatment === "partially_deductible" ? law.deductibleAmount : undefined;
    if (law.treatment === "partially_deductible" && (!exact(law.deductibleAmount) || !law.deductibleAmount.isPositive() ||
        law.deductibleAmount.compare(order.gross) >= 0))
      fail("IRA_REGULAR_DEDUCTION_INVALID", "The signed deductible amount must be positive and less than the regular IRA contribution.");
    const used = usage.reduce((sum, row) => sum.plus(row.amount), Money.zero(order.gross.currency));
    if (!used.equals(compensation.used) || used.plus(order.gross).compare(law.maximum) > 0 || used.plus(order.gross).compare(compensation.maximum) > 0)
      fail("IRA_REGULAR_CAPACITY_INSUFFICIENT", "The signed contribution exceeds independently confirmed annual IRA or compensation room.");
    if (bankFunding === undefined) fail("IRA_REGULAR_BANK_FUNDING_INCOMPLETE", "The regular contribution requires separately authenticated BANK debit permission.");
    const qualified = qualifyRegularIraBankRoute(bankFunding.publisherId, bankFunding.sourceId, {
      asOf: observation.asOf, dataCutoff: observation.dataCutoff,
      runId, eventId: event.operationId, eventAt: at, direction: "debit",
      householdId: domainId("household", event.householdId), personId: domainId("person", event.personId),
      bankAccountId: domainId("account", event.sourceAccountId),
    }, {
      purpose: "regular_ira_contribution", runId, scenarioId, eventId: event.operationId, eventAt: at,
      destinationAccountId: event.destinationAccountId, authorizationId: order.authorizationId, claimId: order.claimId,
      gross: order.gross.toJSON(),
    });
    if (qualified.accountKind !== bankKind || canonicalSerialize(qualified) !== canonicalSerialize(bankFunding))
      fail("IRA_REGULAR_BANK_FUNDING_CHANGED", "The current BANK authorization must match the selected original and signed custody account.");
    regularCapacity = { bankKind, maximum: law.maximum, used, compensationMaximum: compensation.maximum, compensationRuleId: compensation.ruleSnapshotId,
      ...(deductibleAmount === undefined ? {} : { deductibleAmount }) };
  } else if (custody.bankKind !== undefined || permission.regularCapacity !== undefined || history.regularUsage !== undefined) {
    fail("IRA_CONVERSION_AUTHORIZATION_INCOMPLETE", "Regular contribution capacity and BANK funding belong to a separately signed contribution.");
  }
  return { posting: immutableConfiguration({ selection, run: receiptRun, authorizationId: order.authorizationId, claimId: order.claimId,
    gross: order.gross, sourceCashBefore: custody.sourceCashBefore, destinationCashBefore: custody.destinationCashBefore,
    permissionRuleId: permission.ruleId, characterization: regular ? "nondeductible_basis_addition" : rollover ? "traditional_ira_basis_continuity" : "annual_closeout_required",
    ...(regularCapacity === undefined ? {} : { regularCapacity }) }), history: history.rows,
    ...(history.regularUsage === undefined ? {} : { regularUsage: history.regularUsage }) };
}

const codec = "d2-ira-conversion/v1";
const owners = new WeakSet<HouseholdKernelParticipant>();
export const ownsIraConversion = (participant: HouseholdKernelParticipant): boolean => owners.has(participant);
export function observeIraConversionSources(participants: readonly HouseholdKernelParticipant[] | undefined, run: RunContext): void {
  for (const participant of participants ?? []) if (ownsIraConversion(participant)) qualifyIraConversion(participant.economicInputs as IraConversionSelection, run);
}

export function createIraConversionParticipant(input: IraConversionSelection): HouseholdKernelParticipant {
  const selection = iraConversionSelection(input), at = instant(`${selection.effectiveAt}T00:00:00.000Z`);
  const id = selection.movement === "nondeductible_regular_contribution" ? "d2_ira_regular_contribution" : "d2_ira_conversion";
  const source = domainId("account", selection.sourceAccountId), destination = domainId("account", selection.destinationAccountId);
  const regular = selection.movement === "nondeductible_regular_contribution";
  const descriptor: HouseholdWorkDescriptor = { id: selection.operationId, domain: "retirement",
    operationClass: regular ? "retirement:ira_regular_contribution" : selection.movement === "direct_traditional_rollover"
      ? "retirement:ira_rollover" : "retirement:ira_conversion", sequencingInstant: at,
    dependsOn: [], resourceAccesses: [{ kind: "account_cash", accountId: source, mode: "consume" },
      { kind: "account_cash", accountId: destination, mode: "produce" }], traceRefs: [] };
  if (regular) markIraCapacityWork(descriptor, selection.personId);
  const participant = Object.freeze({ id, version: codec, portableCodec: codec, economicInputs: selection,
    prepare: (context, period, _opening, _work, tier) => ({ id, operations: at < period.start || at >= period.end ? [] : [{
      descriptor,
      execute: candidate => {
        const transaction = applyIraConversionAtomically(candidate.state, selection, context);
        if (tier === "summary") {
          const sink = new SummaryOperationSink(context.baseCurrency);
          sink.transaction(transaction);
          return { ...candidate, facts: { summary: { evidence: sink.snapshot() } } };
        }
        return { ...candidate, facts: { transactions: [transaction] } };
      },
    }] }),
    observe: (descriptor, _facts, runtime) => {
      if (descriptor.id !== selection.operationId && descriptor.sequencingInstant === at &&
          (descriptor.resourceAccesses.some(access => access.accountId === source || access.accountId === destination) ||
            regular && iraCapacityWorkOwner(descriptor) === selection.personId))
        fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Same-instant IRA account work requires independently authorized cross-source order.");
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  owners.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec, restore: selection => createIraConversionParticipant(selection as IraConversionSelection), owns: ownsIraConversion });
registerHouseholdCallbackOwner("ira_conversion", participant => owners.has(participant as HouseholdKernelParticipant));
