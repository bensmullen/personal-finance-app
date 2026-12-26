import { failValidation } from "../../../../diagnostics/index.js";
import { sha256 } from "../../../../rules/tax/t1b/contentIdentity.js";
import { registerHouseholdCallbackOwner, type AuthoritativeState } from "../../../../state/index.js";
import { civilDate, instant, type Instant } from "../../../../time/index.js";
import { Money } from "../../../../values/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { taxDiagnostic } from "../../../tax/contracts.js";
import { emptyTaxIncome } from "../../../tax/participant.js";
import type { IraYearInput } from "../../retirement/conversions/index.js";
import { evaluateIraBasisYearChain, type IraOriginalReturnProvider } from "../../retirement/conversions/yearChain/index.js";

export interface IraCloseoutSelection {
  readonly scenarioId: string;
  readonly householdId: string;
  readonly personId: string;
  readonly taxYear: number;
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly digest: string;
}
type CloseoutRun = Pick<RunContext, "runId" | "scenarioId" | "asOf" | "dataCutoff" | "simulationStart" | "simulationEnd">;
export interface IraCloseoutOriginal {
  readonly publisherId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly householdId: string;
  readonly run: CloseoutRun;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
  readonly status: "active" | "withdrawn";
  readonly year: IraYearInput;
}
export interface IraCloseoutOriginals {
  /** Host-owned complete annual book observed at run.dataCutoff. The full run binds the selection. */
  readonly read: (selection: IraCloseoutSelection, run: CloseoutRun) => IraCloseoutOriginal | undefined;
  readonly returns: IraOriginalReturnProvider;
}
let originals: IraCloseoutOriginals | undefined;
export function registerIraCloseoutOriginals(provider: IraCloseoutOriginals): void {
  if (originals !== undefined) throw new Error("IRA_CLOSEOUT_ORIGINALS_DUPLICATE");
  originals = Object.freeze({ ...provider });
}
export const iraCloseoutDigest = (original: IraCloseoutOriginal): string => `ira-closeout-original/v1:sha256:${sha256(canonicalSerialize(original))}`;
export function iraCloseoutSelection(input: IraCloseoutSelection): IraCloseoutSelection {
  const { scenarioId, householdId, personId, taxYear, publisherId, sourceId, revisionId, digest } = input;
  const selection = { scenarioId, householdId, personId, taxYear, publisherId, sourceId, revisionId, digest };
  if (canonicalSerialize(selection) !== canonicalSerialize(input) || !Number.isInteger(taxYear) || taxYear < 1000 || taxYear > 9998 ||
      ![scenarioId, householdId, personId, publisherId, sourceId, revisionId].every(id => typeof id === "string" && id.trim().length > 0 && id.length <= 200) ||
      !/^ira-closeout-original\/v1:sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("IRA_CLOSEOUT_INVALID_SELECTION");
  return immutableConfiguration(selection);
}

const closeAt = (year: number) => instant(`${year}-12-31T23:59:59.999Z`);
function fail(code: string, message: string): never {
  return failValidation({ severity: "error", code, entityType: "ira_annual_closeout", message });
}
function readCloseout(selection: IraCloseoutSelection, run: CloseoutRun): IraCloseoutOriginal | undefined {
  try { return immutableConfiguration(originals?.read(selection, run)); }
  catch { return undefined; }
}
export function qualifyIraCloseout(input: IraCloseoutSelection, context: RunContext) {
  const selection = iraCloseoutSelection(input);
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const run = immutableConfiguration({ runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd });
  const date = closeAt(selection.taxYear);
  if (selection.scenarioId !== scenarioId || date < simulationStart || date >= simulationEnd || date >= dataCutoff || dataCutoff > asOf)
    fail("IRA_CLOSEOUT_SCOPE_INCOMPLETE", "Annual IRA closeout requires an observed year end inside the selected run and known before its cutoff.");
  const original = readCloseout(selection, run);
  if (!original || !originals || originals.returns.publisherId === selection.publisherId ||
      original.publisherId !== selection.publisherId || original.sourceId !== selection.sourceId || original.revisionId !== selection.revisionId ||
      original.householdId !== selection.householdId || original.status !== "active" || canonicalSerialize(original.run) !== canonicalSerialize(run) ||
      instant(original.publishedAt) > instant(original.knownAt) || original.knownAt > dataCutoff ||
      original.year.personId !== selection.personId || original.year.taxYear !== selection.taxYear ||
      !original.year.currency.equals(context.baseCurrency) || !["US", "US:FEDERAL"].includes(original.year.rules?.jurisdiction ?? "") ||
      iraCloseoutDigest(original) !== selection.digest)
    fail("IRA_CLOSEOUT_ORIGINAL_INCOMPLETE", "Annual IRA characterization requires an authenticated closeout book and separate original filing history.");
  const year = original.year;
  const cutoffDate = civilDate(dataCutoff.slice(0, 10));
  // The annual book and independent filings describe what was observable at the source cutoff.
  const chain = evaluateIraBasisYearChain({ personId: selection.personId, asOf: cutoffDate, knownAt: cutoffDate, dataCutoff,
    years: [year] }, originals.returns);
  const result = chain.years[0];
  if (result?.coverage !== "conditional" || !result.details)
    fail("IRA_CLOSEOUT_ORIGINAL_INCOMPLETE", `Annual IRA basis and character require a complete authentic filing chain (${[...chain.reasons, ...(result?.reasons ?? []), ...(result?.annualDiagnosticCodes ?? [])].join(", ")}).`);
  const final = readCloseout(selection, run);
  if (!final || iraCloseoutDigest(final) !== selection.digest)
    fail("IRA_CLOSEOUT_ORIGINAL_CHANGED", "The independently published annual closeout changed during qualification.");
  return { year, details: result.details };
}

function reconcileIraCloseout(state: AuthoritativeState, selection: IraCloseoutSelection, year: IraYearInput): void {
  const taxAccounts = year.accounts.filter(account => ["traditional_ira", "sep_ira", "simple_ira"].includes(account.family));
  const eligible = new Set(taxAccounts.map(account => account.accountId));
  const invested = new Map<string, Money>();
  for (const position of Object.values(state.positions)) if (eligible.has(position.accountId)) {
    const total = invested.get(position.accountId);
    invested.set(position.accountId, total === undefined ? position.carryingValue : total.plus(position.carryingValue));
  }
  for (const account of taxAccounts) {
    const owned = state.accounts[account.accountId], original = account.december31Value?.amount;
    const positionValue = invested.get(account.accountId);
    if (!original || (owned ? owned.kind !== "retirement" || owned.ownerId !== selection.personId ||
      !(positionValue === undefined ? owned.cash : owned.cash.plus(positionValue)).equals(original) :
      !original.isZero() || positionValue !== undefined))
      fail("IRA_CLOSEOUT_VALUE_INCOMPLETE", "Every eligible IRA must match its independently sourced year-end value, including closed and zero accounts.");
  }
  const basisAdditions = new Map(year.basisAdditions.map(addition => [addition.operationId, addition]));
  const conversions = new Map(year.requests.map(request => [request.operationId, request]));
  let postedBasisAdditions = 0;
  const relevant = Object.values(state.d2PostedTransactions ?? {}).flatMap(proof => {
    const r = proof.registration;
    if (r.personId !== selection.personId || r.householdId !== selection.householdId || proof.transaction.date.slice(0, 4) !== String(selection.taxYear)) return [];
    if (r.kind === "ira_conversion_original" && r.conversion.characterization === "nondeductible_basis_addition") {
      const addition = basisAdditions.get(r.operationId), { conversion } = r;
      const deductible = conversion.regularCapacity?.deductibleAmount ?? Money.zero(conversion.gross.currency);
      if (!addition || addition.transactionId !== proof.transaction.id || addition.accountId !== conversion.selection.destinationAccountId ||
          addition.effectiveAt !== conversion.selection.effectiveAt || !addition.amount.equals(conversion.gross.minus(deductible)) ||
          !state.contributions?.[r.operationId]?.eligibleDeduction?.equals(deductible))
        fail("IRA_CLOSEOUT_JOURNAL_INCOMPLETE", "A committed nondeductible contribution is missing or changed in the independent annual basis book.");
      postedBasisAdditions++;
      return [];
    }
    if (r.kind === "ira_conversion_original" && r.conversion.characterization === "annual_closeout_required") {
      const conversion = conversions.get(r.operationId), { selection: movement, gross } = r.conversion;
      if (!conversion || conversion.destinationAccountId !== movement.destinationAccountId)
        fail("IRA_CLOSEOUT_JOURNAL_INCOMPLETE", "The annual conversion must preserve the Roth destination of the committed journal.");
      return [{ id: r.operationId, txId: proof.transaction.id, at: movement.effectiveAt,
        accountId: movement.sourceAccountId, gross, kind: "ira_roth_conversion" }];
    }
    if (r.kind === "retirement_cash_distribution" && r.distribution.instrumentFamily !== "workplace_plan") {
      const d = r.distribution;
      return [{ id: r.operationId, txId: proof.transaction.id, at: civilDate(d.effectiveAt.slice(0, 10)), accountId: d.sourceAccountId,
        gross: d.gross, kind: d.allocations.length ? "rmd" : "ordinary_distribution" }];
    }
    return [];
  });
  const distributions = new Map(year.distributions.map(row => [row.operationId, row]));
  if (relevant.length !== distributions.size || relevant.some(actual => {
    const row = distributions.get(actual.id);
    return !row || row.transactionId !== actual.txId || row.sourceAccountId !== actual.accountId || row.effectiveAt !== actual.at ||
      row.kind !== actual.kind || !row.gross.equals(actual.gross);
  }) || postedBasisAdditions !== basisAdditions.size)
    fail("IRA_CLOSEOUT_JOURNAL_INCOMPLETE", "Annual basis and character require the exact committed IRA distributions and source-backed nondeductible contribution journals.");
}

const codec = "d2-ira-annual-closeout/v1";
const owners = new WeakSet<HouseholdKernelParticipant>();
export const ownsIraCloseout = (participant: HouseholdKernelParticipant): boolean => owners.has(participant);
export function observeIraCloseoutSources(participants: readonly HouseholdKernelParticipant[] | undefined, run: RunContext): void {
  for (const participant of participants ?? []) if (ownsIraCloseout(participant)) qualifyIraCloseout(participant.economicInputs as IraCloseoutSelection, run);
}
export function createIraCloseoutParticipant(input: IraCloseoutSelection): HouseholdKernelParticipant {
  const selection = iraCloseoutSelection(input), at = closeAt(selection.taxYear), id = "d2_ira_closeout";
  const operationId = `ira-annual-closeout:${selection.personId}:${selection.taxYear}`;
  const participant = Object.freeze({ id, version: codec, portableCodec: codec, economicInputs: selection,
    prepare: (context, period, _opening, work) => ({ id, operations: at < period.start || at >= period.end ? [] : [{
      descriptor: { id: operationId, domain: "retirement", operationClass: "retirement:ira_annual_closeout", sequencingInstant: at,
        dependsOn: (work ?? []).filter(operation => operation.sequencingInstant <= at).map(operation => operation.id), resourceAccesses: [], traceRefs: [] },
      execute: candidate => {
        const { year, details } = qualifyIraCloseout(selection, context);
        reconcileIraCloseout(candidate.state, selection, year);
        const requests = new Map(year.requests.map(request => [request.operationId, request]));
        const conversionVintages = details.operations.flatMap(operation => {
          const request = requests.get(operation.operationId);
          return request === undefined ? [] : [{ transactionId: operation.transactionId, effectiveAt: request.effectiveAt,
            sourceAccountId: request.sourceAccountId, destinationAccountId: request.destinationAccountId,
            taxablePrincipal: operation.taxable, nontaxablePrincipal: operation.basisRecovered }];
        });
        return { ...candidate, facts: {
          resolvedTaxDiagnosticSourceIds: details.operations.map(operation => operation.operationId),
          taxEconomics: [{ sourceId: operationId, at, allocation: "1", traceRefs: [],
            income: { ...emptyTaxIncome(), traditionalDistributions: details.gross, traditionalDistributionBasisRecovered: details.basisRecovered },
            federalOnly: true, iraCloseout: { personId: selection.personId, taxYear: selection.taxYear, sourceId: selection.sourceId,
              remainingBasis: details.remainingBasis, conversionVintages }, facts: { residenceJurisdictions: [], workJurisdictions: [], eligibility: {} } }],
          taxDiagnostics: [taxDiagnostic("ira_post_closeout_additional_tax",
            "Federal ordinary character is reconciled. Additional distribution tax and state and local characterization require their own effective law.", undefined, operationId)],
        } };
      },
    }] }),
  } satisfies HouseholdKernelParticipant);
  owners.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec, restore: selection => createIraCloseoutParticipant(selection as IraCloseoutSelection), owns: ownsIraCloseout });
registerHouseholdCallbackOwner("ira_closeout", participant => owners.has(participant as HouseholdKernelParticipant));
