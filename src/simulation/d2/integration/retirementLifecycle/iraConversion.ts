import { failValidation } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { applyIraConversionAtomically, registerHouseholdCallbackOwner, registerIraConversionAuthority,
  type D2SettlementSourceContext, type IraConversionObservation, type IraConversionPosting } from "../../../../state/index.js";
import { instant, type Instant } from "../../../../time/index.js";
import { Money } from "../../../../values/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { conversionRoles, iraConversionSelection, type ConversionOriginalPin, type ConversionRole, type IraConversionSelection } from "./iraConversionSelection.js";

interface ConversionPayloads {
  readonly custody: { readonly sourceOwnerId: string; readonly destinationOwnerId: string; readonly sourceFamily: IraConversionSelection["sourceFamily"];
    readonly destinationFamily: "roth_ira"; readonly sourceCashBefore: Money; readonly destinationCashBefore: Money; readonly cash: "settled_unencumbered" };
  readonly instruction: { readonly authorizationId: string; readonly claimId: string; readonly gross: Money; readonly withholding: Money;
    readonly route: "direct_trustee"; readonly signedBy: string };
  readonly permission: { readonly permission: "permitted" | "denied"; readonly ruleId: string; readonly route: "direct_trustee" };
  readonly history: { readonly coverage: "complete_person_year_conversion_usage"; readonly rows: IraConversionObservation["history"] };
}
type ConversionScope = Omit<IraConversionSelection, "originals"> & IraConversionPosting["run"];
export interface IraConversionOriginal<K extends ConversionRole> {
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
export type IraConversionPorts = { readonly [K in ConversionRole]?: (pin: ConversionOriginalPin, scope: ConversionScope,
  observation: D2SettlementSourceContext) => { readonly original: IraConversionOriginal<K>; readonly checkedAt: Instant;
    readonly completeThrough: Instant } | undefined };
export const iraConversionDigest = <K extends ConversionRole>(original: IraConversionOriginal<K>): string =>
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
  const selection = iraConversionSelection(input), { originals, ...event } = selection;
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = run;
  const receiptRun = { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd };
  const scope = immutableConfiguration({ ...event, ...receiptRun });
  const at = instant(`${selection.effectiveAt}T00:00:00.000Z`);
  if (selection.scenarioId !== scenarioId || at < simulationStart || at >= simulationEnd || at > dataCutoff || dataCutoff > asOf ||
      asOf > observation.asOf || dataCutoff > observation.dataCutoff || observation.dataCutoff > observation.asOf)
    fail("IRA_CONVERSION_SCOPE_MISMATCH", "The direct conversion must belong to the admitted run, ownership and observation window.");
  const read = <K extends ConversionRole>(role: K): IraConversionOriginal<K> | undefined => {
    const pin = originals[role];
    const current = ports?.[role]?.(pin, scope, observation);
    if (!current || current.checkedAt !== observation.asOf || current.completeThrough !== observation.dataCutoff) return undefined;
    const o = immutableConfiguration(current.original);
    return o.role === role && o.status === "active" && o.publisherId === pin.publisherId && o.sourceId === pin.sourceId &&
      o.revisionId === pin.revisionId && instant(o.publishedAt) <= instant(o.knownAt) && o.knownAt <= dataCutoff &&
      canonicalSerialize(o.scope) === canonicalSerialize(scope) && iraConversionDigest(o) === pin.digest ? o : undefined;
  };
  const readSafe = <K extends ConversionRole>(role: K) => {
    try { return read(role); } catch { return undefined; }
  };
  const custody = readSafe("custody")?.payload, order = readSafe("instruction")?.payload;
  const permission = readSafe("permission")?.payload, history = readSafe("history")?.payload;
  const required = conversionRoles.filter((_, index) => ![custody, order, permission, history][index]);
  if (!custody || !order || !permission || !history)
    fail("IRA_CONVERSION_ORIGINAL_INCOMPLETE", `The conversion requires independently authenticated originals for ${required.join(", ")}.`);
  const exact = (value: Money): boolean => value instanceof Money && !value.isNegative() && value.currency.equals(order.gross.currency) &&
    value.amount.fitsScale(value.currency.minorUnitScale);
  if (custody.sourceOwnerId !== selection.personId || custody.destinationOwnerId !== selection.personId || custody.sourceFamily !== selection.sourceFamily ||
      custody.destinationFamily !== "roth_ira" || custody.cash !== "settled_unencumbered" || !id(order.authorizationId) || !id(order.claimId) ||
      order.authorizationId === order.claimId || order.signedBy !== originals.instruction.publisherId || order.route !== "direct_trustee" ||
      permission.permission !== "permitted" || permission.route !== "direct_trustee" || !id(permission.ruleId) ||
      ![order.gross, order.withholding, custody.sourceCashBefore, custody.destinationCashBefore].every(exact) ||
      !order.gross.isPositive() || !order.withholding.isZero() || order.gross.compare(custody.sourceCashBefore) > 0)
    fail("IRA_CONVERSION_AUTHORIZATION_INCOMPLETE", "Only the independently authorized direct liquid IRA-to-Roth movement with confirmed zero withholding is supported.");
  const identities = history.rows.flatMap(row => [row.operationId, row.claimId, row.authorizationId]);
  if (history.coverage !== "complete_person_year_conversion_usage" || history.rows.length > 10_000 ||
      !identities.every(id) || new Set(identities).size !== identities.length ||
      [event.operationId, order.claimId, order.authorizationId].some(value => identities.includes(value)) ||
      history.rows.some(row => !exact(row.gross) || !row.gross.isPositive() || !id(row.sourceAccountId) || !id(row.destinationAccountId)))
    fail("IRA_CONVERSION_HISTORY_INCOMPLETE", "The source must confirm complete nonreplayed person-year conversion usage.");
  return { posting: immutableConfiguration({ selection, run: receiptRun, authorizationId: order.authorizationId, claimId: order.claimId,
    gross: order.gross, sourceCashBefore: custody.sourceCashBefore, destinationCashBefore: custody.destinationCashBefore,
    permissionRuleId: permission.ruleId, characterization: "annual_closeout_required" }), history: history.rows };
}

const codec = "d2-ira-conversion/v1";
const owners = new WeakSet<HouseholdKernelParticipant>();
export const ownsIraConversion = (participant: HouseholdKernelParticipant): boolean => owners.has(participant);
export function observeIraConversionSources(participants: readonly HouseholdKernelParticipant[] | undefined, run: RunContext): void {
  for (const participant of participants ?? []) if (ownsIraConversion(participant)) qualifyIraConversion(participant.economicInputs as IraConversionSelection, run);
}

export function createIraConversionParticipant(input: IraConversionSelection): HouseholdKernelParticipant {
  const selection = iraConversionSelection(input), at = instant(`${selection.effectiveAt}T00:00:00.000Z`), id = "d2_ira_conversion";
  const source = domainId("account", selection.sourceAccountId), destination = domainId("account", selection.destinationAccountId);
  const participant = Object.freeze({ id, version: codec, portableCodec: codec, economicInputs: selection,
    prepare: (context, period, _opening, _work, tier) => ({ id, operations: at < period.start || at >= period.end ? [] : [{
      descriptor: { id: selection.operationId, domain: "retirement", operationClass: "retirement:ira_conversion", sequencingInstant: at,
        dependsOn: [], resourceAccesses: [{ kind: "account_cash", accountId: source, mode: "consume" },
          { kind: "account_cash", accountId: destination, mode: "produce" }], traceRefs: [] },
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
          descriptor.resourceAccesses.some(access => access.accountId === source || access.accountId === destination))
        fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Same-instant IRA account work requires independently authorized cross-source order.");
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  owners.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec, restore: selection => createIraConversionParticipant(selection as IraConversionSelection), owns: ownsIraConversion });
registerHouseholdCallbackOwner("ira_conversion", participant => owners.has(participant as HouseholdKernelParticipant));
