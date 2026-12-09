import { ValidationError } from "../../../../diagnostics/index.js";
import { generatedOccurrenceKey } from "../../../../identity/index.js";
import { calculationTraceId, calculationTraceRef, mergeTraceRefs, type CalculationTraceRef } from "../../../../lineage/index.js";
import { activeAuthoritativeClaims, executeMixedBankMedicarePayment, executeMixedSsaMedicarePayment,
  isQualifiedHouseholdMedicareFrontier, registerHouseholdCallbackOwner, stageMixedMedicareNonmonetaryDue,
  type indexHouseholdMedicareFrontier } from "../../../../state/index.js";
import type { Period } from "../../../../time/index.js";
import { Money, sumMoney } from "../../../../values/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import type { HouseholdWorkDescriptor } from "../../../intraperiodScheduler.js";
import type { HouseholdOperationFacts } from "../../../r3/domainOperations.js";
import type { OperationResult, OperationState, PreparedOperationParticipant } from "../../../r3/operations.js";
import type { RunContext } from "../../../run.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { mixedMedicareRouteCodec, registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import { taxDiagnostic, taxOutputCapabilities } from "../../../tax/contracts.js";
import { nativeMonthInput, type MedicareRouteMonthDescriptor } from "./monthDescriptor.js";
import { validateMedicareRouteRunScopeReference, type MedicareRouteRunScopeReference } from "./runScope.js";

const participantId = "d2_medicare_routes";
const participantVersion = "medicare-routes/v1";

export interface MixedMedicareRouteConfiguration {
  readonly scope: MedicareRouteRunScopeReference;
  readonly descriptors: readonly MedicareRouteMonthDescriptor[];
}

const ownedParticipants = new WeakSet<object>();
const ownsParticipant = (participant: object): boolean => ownedParticipants.has(participant);
const fail = (message: string): never => {
  throw new ValidationError({ severity: "error", code: "MEDICARE_ROUTE_EXECUTION_NOT_ADMITTED", message,
    entityType: "medicare_route" });
};

function exactFields(value: object, names: readonly string[]): void {
  if (value === null || typeof value !== "object" ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
      Reflect.ownKeys(value).length !== names.length ||
      names.some(name => !isDataField(value, name))) fail("Expected the exact mixed Medicare configuration fields");
}

function isDataField(value: object, name: PropertyKey): boolean {
  const field = Object.getOwnPropertyDescriptor(value, name);
  return field?.enumerable === true && Object.hasOwn(field, "value") && field.value !== undefined;
}

function dense<T>(array: readonly T[]): readonly T[] {
  if (!Array.isArray(array) || Object.getPrototypeOf(array) !== Array.prototype ||
      Reflect.ownKeys(array).length !== array.length + 1) fail("Expected a dense Medicare month inventory");
  for (let index = 0; index < array.length; index++)
    if (!isDataField(array, index)) fail("Expected a Medicare month data entry");
  return array;
}

/** Fixes the portable shape and factory identity without granting posting authority. */
export function createMixedMedicareRouteParticipant(input: MixedMedicareRouteConfiguration): HouseholdKernelParticipant {
  exactFields(input, ["scope", "descriptors"]);
  validateMedicareRouteRunScopeReference(input.scope);
  const descriptors = [...dense(input.descriptors)];
  for (const descriptor of descriptors) nativeMonthInput(descriptor, undefined, true);
  descriptors.sort((a, b) => a.monthKey < b.monthKey ? -1 : a.monthKey > b.monthKey ? 1 : 0);
  if (!descriptors.length || new Set(descriptors.map(descriptor => descriptor.monthKey)).size !== descriptors.length)
    fail("Expected one descriptor per configured household month");
  const configuration = immutableConfiguration({ scope: input.scope, descriptors });
  const participant: HouseholdKernelParticipant = Object.freeze({
    id: participantId,
    version: participantVersion,
    portableCodec: mixedMedicareRouteCodec,
    economicInputs: configuration,
    prepare: () => fail("Mixed Medicare execution requires independently admitted run and replay scope"),
  });
  ownedParticipants.add(participant);
  return participant;
}

const ssaDiagnostics = Object.freeze([taxDiagnostic("ssa_provisional_income",
  "Gross SSA and Medicare cash execution is recorded. Social Security provisional income, deductibility and projected tax remain unsupported.")]);
const bankDiagnostics = Object.freeze([taxDiagnostic("medicare_bank_tax_characterization",
  "Medicare BANK payments are recorded; medical deductibility and projected tax remain unsupported.")]);
const ssaCapabilities = immutableConfiguration({ ...taxOutputCapabilities(ssaDiagnostics),
  ssaMedicareExecution: { dependency: "tax_independent" as const, status: "complete" as const, diagnostics: [] },
  verifiedZeroSsaWithholding: { dependency: "tax_independent" as const, status: "complete" as const, diagnostics: [] } });
const bankCapabilities = immutableConfiguration(taxOutputCapabilities(bankDiagnostics));

/** Work prepared from the state-owned source inventory. The execution
 * callbacks invoke the existing actual transitions on each candidate. */
export function prepareMixedMedicareOperations(
  frontier: NonNullable<ReturnType<typeof indexHouseholdMedicareFrontier>>,
  context: RunContext, period: Period, tier: "summary" | "detail",
): PreparedOperationParticipant<HouseholdOperationFacts> {
  if (!isQualifiedHouseholdMedicareFrontier(frontier, context))
    fail("Mixed Medicare scheduling requires the state-owned frontier and exact original run");
  const { runId, scenarioId, asOf, dataCutoff, baseCurrency } = context;
  const zero = Money.zero(baseCurrency);
  return { id: participantId, operations: frontier.events(period).map(({ descriptor: month, due }) => {
    const kind = "record" in due ? due.record.kind : due.kind;
    const eventAt = "record" in due ? due.record.eventAt : due.eventAt;
    const qualification = { runId, scenarioId, asOf, dataCutoff, eventAt };
    const eventId = "record" in due ? due.key : due.kind === "ssa" ? due.payment.nativeHousehold.context.eventId : due.context.eventId;
    const traceRefs: readonly CalculationTraceRef[] = "record" in due ? [] : due.kind === "bank" ? due.expense.recognition.traceRefs ?? []
      : mergeTraceRefs([due.payment.payable.source.ruleSnapshotId, ...due.payment.requests.map(request => request.terms.traceId)]
        .map(ref => calculationTraceRef(calculationTraceId(ref)))) ?? [];
    const descriptor: HouseholdWorkDescriptor = Object.freeze({
      id: eventId, domain: "medicare_routes", operationClass: `medicare_routes:${kind}`, sequencingInstant: eventAt,
      dependsOn: [], traceRefs,
      resourceAccesses: "record" in due ? [] : due.kind === "bank"
        ? [{ kind: "account_cash" as const, accountId: due.context.bankAccountId, mode: "consume" as const }]
        : due.net.isPositive() ? [{ kind: "account_cash" as const, accountId: due.payment.bankAccountId, mode: "produce" as const }] : [],
      ...("kind" in due && due.kind === "bank" ? {
        primitiveInstanceId: due.recurrenceId, occurrenceIdentity: generatedOccurrenceKey({
          scenarioId, primitiveInstanceId: due.recurrenceId, scheduledAt: eventAt,
          semanticEffectType: "expense-recognition", economicTargetId: due.expense.expenseId,
        }),
      } : {}),
    });
    return { descriptor, execute: (opening: OperationState): OperationResult<HouseholdOperationFacts> => {
      if ("record" in due) return { ...opening,
        state: stageMixedMedicareNonmonetaryDue(opening.state, month, { ...qualification, key: due.key }), facts: {} };
      const ssa = due.kind === "ssa" ? executeMixedSsaMedicarePayment(opening.state, month,
        { ...qualification, eventId, paymentClaimId: due.key }) : undefined;
      const bank = due.kind === "bank" ? executeMixedBankMedicarePayment(opening.state, month,
        { ...qualification, eventId, claimId: due.key }) : undefined;
      const state = ssa?.state ?? bank!.state;
      const transactions = ssa ? [ssa.record.transaction] : bank!.settlementTransaction
        ? [bank!.recognitionTransaction, bank!.settlementTransaction] : [bank!.recognitionTransaction];
      const amounts = (type: "income" | "expense" | "cash", posting: "credit" | "debit") =>
        sumMoney(transactions.flatMap(transaction => transaction.legs.flatMap(leg =>
          leg.type === type && leg.posting === posting ? [leg.amount] : [])), baseCurrency);
      const cash = {
        recurringIncomeRecognized: amounts("income", "credit"), recurringExpenseRecognized: amounts("expense", "debit"),
        expenseCashSettlement: bank ? amounts("cash", "credit") : zero,
        outstandingExpenseObligations: sumMoney(activeAuthoritativeClaims(state, "expense_payable").map(claim => claim.outstandingAmount), baseCurrency),
        diagnostics: bank?.funding.issues ?? [], constraintOutcomes: bank ? [bank.funding.outcome] : [],
        liquidityShortfalls: bank?.funding.liquidityShortfall ? [bank.funding.liquidityShortfall] : [],
      };
      const facts = { outputCapabilities: ssa ? ssaCapabilities : bankCapabilities,
        taxDiagnostics: ssa ? ssaDiagnostics : bankDiagnostics, traceRefs };
      if (tier === "summary") {
        const sink = new SummaryOperationSink(baseCurrency);
        for (const transaction of transactions) sink.transaction(transaction);
        return { ...opening, state, facts: { ...facts, summary: { cash, evidence: sink.snapshot() } } };
      }
      return { ...opening, state, facts: { ...facts, cash: {
        ...cash, period, transactions, traceRefs, endingCash: sumMoney(Object.values(state.accounts).map(account => account.cash), baseCurrency),
        recognitions: ssa?.record.recognitions ?? [bank!.recognition],
        settlementProposals: bank ? [bank.proposal] : [], settlements: bank?.settlement ? [bank.settlement] : [],
        effects: bank?.effects ?? [], incomeOccurrences: [], expenseOccurrences: [],
      } } };
    } };
  }) };
}

registerHouseholdCallbackOwner("medicare_routes", ownsParticipant);
registerHouseholdParticipantCodec({ codec: mixedMedicareRouteCodec,
  restore: inputs => createMixedMedicareRouteParticipant(inputs as MixedMedicareRouteConfiguration),
  owns: ownsParticipant });
