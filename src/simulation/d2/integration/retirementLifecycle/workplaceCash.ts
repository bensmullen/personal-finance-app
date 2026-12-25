import { failValidation } from "../../../../diagnostics/index.js";
import { accountingTransactionId, type AccountingTransaction } from "../../../../accounting/index.js";
import { domainId } from "../../../../identity/index.js";
import { applyWorkplaceCashAtomically, registerHouseholdCallbackOwner, registerWorkplaceCashAuthority, taxBalanceIds, type D2SettlementSourceContext,
  type WorkplaceCashObservation, type WorkplaceCashPosting } from "../../../../state/index.js";
import { civilDate, instant } from "../../../../time/index.js";
import { Money, Unit } from "../../../../values/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { workplaceCapacityWorkScopes } from "../../../intraperiodScheduler.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import type { RunContext } from "../../../run.js";
import { capacityKey } from "../../retirement/plans/index.js";
import { bindPlanContributionOriginals } from "../../retirement/plans/originalBinding/index.js";
import type { OriginalProvider, OriginalPublication } from "../../retirement/plans/originalBinding/types.js";
import { observeWorkplacePaycheck } from "../householdWages/index.js";
import { workplaceCashSelection, workplaceCashSelections, workplaceCashSource, type WorkplaceCashSelection,
  type WorkplaceCashSource } from "./workplaceSelection.js";

type WorkplaceProviders = (run: WorkplaceCashPosting["run"], observation: D2SettlementSourceContext) => readonly OriginalProvider[];
let providers: WorkplaceProviders | undefined;
export function registerWorkplaceCashOriginals(ports: WorkplaceProviders): void {
  if (providers !== undefined) throw new Error("WORKPLACE_CASH_ORIGINALS_DUPLICATE");
  providers = ports;
  registerWorkplaceCashAuthority(qualifyWorkplaceCash);
}

function fail(code: string, message: string): never {
  return failValidation({ severity: "error", code, entityType: "workplace_cash_original", message });
}

export function qualifyWorkplaceCash(input: WorkplaceCashSelection, run: WorkplaceCashPosting["run"],
  observation: D2SettlementSourceContext = run): WorkplaceCashObservation {
  const selection = workplaceCashSelection(input);
  const at = instant(`${selection.effectiveAt}T00:00:00.000Z`), cutoff = civilDate(run.dataCutoff.slice(0, 10));
  const taxYear = Number(selection.effectiveAt.slice(0, 4));
  if (selection.scenarioId !== run.scenarioId || at < run.simulationStart || at >= run.simulationEnd || at > run.dataCutoff ||
      run.dataCutoff > run.asOf || run.asOf > observation.asOf || run.dataCutoff > observation.dataCutoff || observation.dataCutoff > observation.asOf)
    fail("WORKPLACE_CASH_SCOPE_MISMATCH", "The workplace cash original must belong to the admitted run, cutoff and horizon.");
  let ports: readonly OriginalProvider[];
  try { ports = providers?.(run, observation) ?? []; }
  catch { fail("WORKPLACE_CASH_ORIGINAL_INCOMPLETE", "The registered workplace original source could not be observed."); }
  let funding: OriginalPublication<"funding"> | undefined;
  let history: OriginalPublication<"history"> | undefined;
  const observedCutoff = civilDate(observation.dataCutoff.slice(0, 10));
  const bindings = bindPlanContributionOriginals({ householdId: selection.householdId, taxYear,
    asOf: cutoff, dataCutoff: cutoff, observationCutoff: observedCutoff, qualification: "observed",
    period: { start: civilDate(`${taxYear}-01-01`), endExclusive: civilDate(`${taxYear + 1}-01-01`) },
    operationIds: [selection.operationId], pins: selection.pins,
    ...(selection.publicationScope === "operation" ? { postingOperationId: selection.operationId } : {}),
  }, ports.map(port => ({
    role: port.role, publisherId: port.publisherId, environment: port.environment,
    readOriginals: query => {
      const book = port.readOriginals(query);
      const original = book?.originals[0];
      if (original?.role === "funding") funding = immutableConfiguration(original);
      if (original?.role === "history") history = immutableConfiguration(original);
      return book;
    },
    authenticate: inventory => port.authenticate(inventory),
  })));
  const candidate = bindings.candidates[0];
  if (!candidate || !funding || !history) {
    const reason = bindings.diagnostics.length > 0 ? bindings.diagnostics.map(({ role, code }) => `${role} ${code}`).join(", ")
      : bindings.coverage[0]?.diagnosticCodes.join(", ") ?? "missing original";
    fail("WORKPLACE_CASH_ORIGINAL_INCOMPLETE", `Workplace cash requires complete independently authenticated plan, funding, legal and history originals (${reason}).`);
  }
  const authorization = funding.payload.authorizations.find(row => row.operationId === selection.operationId);
  if (!authorization) fail("WORKPLACE_CASH_FUNDING_INCOMPLETE", "The full signed funding election is required.");
  const fundingIntent = candidate.fundingIntent;
  if (candidate.personId !== selection.personId || candidate.family !== selection.family || candidate.destinationAccountId !== selection.destinationAccountId ||
      candidate.effectiveAt !== selection.effectiveAt)
    fail("WORKPLACE_CASH_SCOPE_MISMATCH", "The signed funding must match the selected member, account, plan family and effective date.");
  let payroll: WorkplaceCashPosting["payroll"];
  let payrollTransaction: AccountingTransaction | undefined;
  let destinationCashBefore: WorkplaceCashPosting["destinationCashBefore"];
  if (fundingIntent.kind === "employer_owned_asset_intent") {
    const settlement = authorization.employerCashSettlement;
    if (!settlement || selection.payroll !== undefined || !settlement.deposited.equals(candidate.amount))
      fail("WORKPLACE_CASH_FUNDING_INCOMPLETE", "An employer deposit requires a signed settled cash original.");
    destinationCashBefore = settlement.destinationCashBefore;
  } else {
    const selected = selection.payroll, settlement = authorization.employeePayrollSettlement;
    if (!selected || !settlement || selected.original.sourceId !== settlement.wageSourceId ||
        selected.original.revisionId !== settlement.wageRevisionId || selected.bankAccountId === selection.destinationAccountId)
      fail("WORKPLACE_PAYCHECK_ORIGINAL_REQUIRED", "The selected contribution requires an exact signed paycheck and complete withholding evidence.");
    const bankAccountId = domainId("account", selected.bankAccountId), positionId = domainId("position", settlement.positionId);
    const eventId = `tx:recognition:income:${selected.incomeId}:${at}`;
    const { original, evidence } = observeWorkplacePaycheck({ version: "household-wage-source/v1", bank: selected.bank,
      original: selected.original, journalKind: "payroll_income" }, {
      runId: run.runId, eventId, eventAt: at, asOf: observation.asOf, dataCutoff: observation.dataCutoff,
      householdId: domainId("household", selection.householdId), personId: domainId("person", selection.personId), bankAccountId, direction: "credit",
    }, { incomeId: selected.incomeId, scenarioId: run.scenarioId });
    const [credit] = original.transaction.legs.filter(leg => leg.type === "cash" && leg.accountId === bankAccountId && leg.posting === "debit");
    const [allocation] = original.transaction.legs.filter(leg => leg.type === "asset" && leg.entityId === positionId && leg.posting === "debit");
    const elections = (original.stream.payrollWithholding ?? []).filter(row => row.start <= at && (row.end === undefined || at < row.end));
    const withholding = elections.map(row => {
      if (row.incomeId !== selected.incomeId || row.ownerId !== selection.personId || row.employerId !== candidate.sponsorId ||
          row.depositAccountId !== bankAccountId || row.calculation.kind !== "fixed" || !row.userConfirmed ||
          !row.calculation.amount.currency.equals(candidate.amount.currency) || row.calculation.amount.isNegative() ||
          !row.calculation.amount.amount.fitsScale(candidate.amount.currency.minorUnitScale))
        fail("WORKPLACE_PAYCHECK_WITHHOLDING_INCOMPLETE", "Withholding requires the independently signed fixed remittance for this paycheck and jurisdiction.");
      return { jurisdiction: row.jurisdiction, amount: row.calculation.amount };
    }).filter(row => row.amount.isPositive());
    if (new Set(elections.map(row => row.jurisdiction)).size !== elections.length || !withholding.every(row => {
      const key = taxBalanceIds(row.jurisdiction, String(taxYear)).creditPositionId;
      const legs = original.transaction.legs.filter(leg => leg.type === "asset" && leg.entityId === key);
      const leg = legs[0];
      return key !== positionId && legs.length === 1 && leg?.type === "asset" && leg.posting === "debit" && leg.amount.equals(row.amount) &&
        leg.quantity?.unit.equals(Unit.of("usd_tax_credit")) && leg.quantity.amount.equals(row.amount.amount);
    }) || !withholding.reduce((sum, row) => sum.plus(row.amount), Money.zero(original.gross.currency)).equals(settlement.withholding))
      fail("WORKPLACE_PAYCHECK_WITHHOLDING_MISMATCH", "Signed wage and contribution originals must agree on withheld tax credit cents.");
    if (original.knownAt > run.dataCutoff || original.employerId !== candidate.sponsorId || !allocation || allocation.type !== "asset" ||
        !allocation.quantity || !allocation.quantity.amount.isPositive() || !allocation.amount.equals(candidate.amount) ||
        original.transaction.legs.length !== (credit === undefined ? 2 : 3) + withholding.length ||
        !original.gross.minus(candidate.amount).minus(settlement.withholding).equals(credit?.amount ?? Money.zero(original.gross.currency)))
      fail("WORKPLACE_PAYCHECK_ALLOCATION_MISMATCH", "Original paycheck gross must reconcile to the sole signed employee contribution, withholdings and BANK deposit.");
    payroll = { bankAccountId, bankOwnerId: evidence.route.personOwnerId ?? selection.householdId, bankKind: evidence.route.accountKind,
      bankCashBefore: settlement.bankCashBefore, positionId, originalTransactionId: original.transaction.id, withholding };
    payrollTransaction = original.transaction;
    destinationCashBefore = settlement.destinationCashBefore;
  }
  const scopes = bindings.capacityProposals.map(row => ({
    identity: row.limitScope.kind === "annual_additions" ? `person:${row.personId}:401k_additions:${row.limitScope.aggregationId}:${row.taxYear}` :
      row.limitScope.kind === "aggregate_deferral" ? `person:${row.personId}:401k_elective:${row.taxYear}` : capacityKey(row.personId, row.taxYear, row),
    sourceKey: capacityKey(row.personId, row.taxYear, row), ruleSnapshotId: row.ruleSnapshotId,
    limit: row.proposedUsage.plus(row.proposedHeadroom), prior: row.priorUsage,
  }));
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = run;
  const posting: WorkplaceCashPosting = { selection, run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd },
    sponsorId: candidate.sponsorId, planId: candidate.planId, claimId: candidate.claimId, authorizationId: candidate.authorizationId,
    fundingSourceReferenceId: candidate.fundingSourceReferenceId, sourceAccountId: authorization.sourceAccountId,
    amount: candidate.amount, destinationCashBefore, taxBucket: candidate.taxBucket, scopes, ...(payroll === undefined ? {} : { payroll }) };
  return { posting: immutableConfiguration(posting), usages: history.payload.operations,
    ...(payrollTransaction === undefined ? {} : { payrollTransaction }) };
}

const codec = "d2-workplace-cash/v1", scheduleCodec = "d2-workplace-cash/schedule-v1";
const owners = new WeakSet<HouseholdKernelParticipant>();
export const ownsWorkplaceCash = (participant: HouseholdKernelParticipant): boolean => owners.has(participant);
export function observeWorkplaceCashSources(participants: readonly HouseholdKernelParticipant[] | undefined, run: RunContext): void {
  for (const participant of participants ?? []) if (ownsWorkplaceCash(participant)) {
    for (const selection of workplaceCashSelections(participant.economicInputs as WorkplaceCashSource)) qualifyWorkplaceCash(selection, run);
  }
}

export function createWorkplaceCashParticipant(input: WorkplaceCashSource): HouseholdKernelParticipant {
  const economicInputs = workplaceCashSource(input), id = "d2_workplace_cash";
  const version = Array.isArray(economicInputs) ? scheduleCodec : codec;
  const entries = workplaceCashSelections(economicInputs).map(selection => {
    const at = instant(`${selection.effectiveAt}T00:00:00.000Z`);
    const accountId = domainId("account", selection.destinationAccountId);
    const bank = selection.payroll === undefined ? undefined : domainId("account", selection.payroll.bankAccountId);
    const operationId = selection.payroll === undefined ? selection.operationId :
      accountingTransactionId(`tx:recognition:income:${selection.payroll.incomeId}:${at}`);
    return { selection, at, accountId, bank, operationId };
  });
  const participant = Object.freeze({ id, version, portableCodec: version, economicInputs,
    prepare: (context, period, _opening, work, tier) => {
      const active = entries.filter(({ at }) => at >= period.start && at < period.end);
      const resources = new Map<string, Set<string>>();
      const operations: ReturnType<HouseholdKernelParticipant["prepare"]>["operations"][number][] = [];
      for (const { selection, at, accountId, bank, operationId } of active) {
        const { posting } = qualifyWorkplaceCash(selection, context);
        const used = resources.get(at) ?? new Set<string>();
        const keys = [`cash:${accountId}`, ...(bank === undefined ? [] : [`cash:${bank}`]), ...posting.scopes.map(scope => `scope:${scope.identity}`)];
        if (keys.some(key => used.has(key)) || work?.some(descriptor => descriptor.sequencingInstant === at && workplaceCapacityWorkScopes(descriptor).some(scope =>
          posting.scopes.some(own => own.identity === scope))))
          fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Same-instant independently sourced contributions share cash or statutory scope without an authorized order.");
        keys.forEach(key => used.add(key));
        resources.set(at, used);
        operations.push({
          descriptor: { id: operationId, domain: "retirement", operationClass: "retirement:workplace_cash_deposit", sequencingInstant: at,
            dependsOn: [], resourceAccesses: [{ kind: "account_cash", accountId, mode: "produce" },
              ...(bank === undefined ? [] : [{ kind: "account_cash" as const, accountId: bank, mode: "produce" as const }])], traceRefs: [] },
          execute: candidate => {
            const transaction = applyWorkplaceCashAtomically(candidate.state, selection, context);
            if (tier === "summary") {
              const sink = new SummaryOperationSink(context.baseCurrency);
              sink.transaction(transaction);
              return { ...candidate, facts: { summary: { evidence: sink.snapshot() } } };
            }
            return { ...candidate, facts: { transactions: [transaction] } };
          },
        });
      }
      return { id, operations };
    },
    observe: (descriptor, _facts, runtime) => {
      if (entries.some(({ operationId, at, accountId, bank }) => descriptor.id !== operationId && descriptor.sequencingInstant === at &&
          descriptor.resourceAccesses.some(access => access.accountId === accountId || (bank !== undefined && access.accountId === bank))))
        fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Same-instant workplace deposit and account work require an independently authorized order.");
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  owners.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec, restore: selection => createWorkplaceCashParticipant(selection as WorkplaceCashSelection), owns: ownsWorkplaceCash });
registerHouseholdParticipantCodec({ codec: scheduleCodec, restore: selections => createWorkplaceCashParticipant(selections as readonly WorkplaceCashSelection[]), owns: ownsWorkplaceCash });
registerHouseholdCallbackOwner("workplace_cash", participant => owners.has(participant as HouseholdKernelParticipant));
