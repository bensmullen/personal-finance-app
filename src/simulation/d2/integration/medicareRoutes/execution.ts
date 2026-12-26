import { ValidationError } from "../../../../diagnostics/index.js";
import { domainId, generatedOccurrenceKey } from "../../../../identity/index.js";
import { calculationTraceId, calculationTraceRef, mergeTraceRefs, type CalculationTraceRef } from "../../../../lineage/index.js";
import { outstandingExpenseClaimsAmount, executeMixedBankMedicarePayment, executeMixedSsaMedicarePayment,
  isCanonicalTaxParticipant, isConsumerDebtOriginalParticipant,
  isDomainMechanicsParticipant, isMixedMedicareAuthorityParticipant, isQualifiedHouseholdMedicareFrontier, isSsaMedicareAuthorityParticipant,
  isOwnedHouseholdCallbackParticipant, registerHouseholdCallbackOwner, stageMixedMedicareNonmonetaryDue, type AuthoritativeState,
  type indexHouseholdMedicareFrontier } from "../../../../state/index.js";
import type { Period } from "../../../../time/index.js";
import { Money, sumMoney } from "../../../../values/index.js";
import type { ExecutableHouseholdProjection, HouseholdKernelParticipant } from "../../../householdExecution.js";
import type { HouseholdWorkDescriptor } from "../../../intraperiodScheduler.js";
import type { HouseholdOperationFacts } from "../../../r3/domainOperations.js";
import type { OperationResult, OperationState, PreparedOperationParticipant } from "../../../r3/operations.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import type { RecurringExpenseStream } from "../../../verticalSlice2.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { mixedMedicareRouteCodec, registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import type { DomainMechanicsInput } from "../../../domainMechanics.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import { taxDiagnostic, taxOutputCapabilities, type TaxOutputCapabilities } from "../../../tax/contracts.js";
import { nativeMonthInput, type MedicareRouteMonthDescriptor } from "./monthDescriptor.js";
import { validateMedicareRouteRunScopeReference, type MedicareRouteRunScopeReference } from "./runScope.js";
import { medicareBankExpenseInventory, medicareBankInventory, medicareRouteMonth } from "../medicareBank/routeInventory.js";
import type { SsaMedicareInput } from "../ssaMedicare/index.js";
import { recheckDistinctWages } from "../ssaMedicare/wageExclusivity.js";
import { ownsAftertaxPremiumGuard } from "../aftertaxPremiums/index.js";
import { ownsFsaCashParticipant, verifyFsaCashExpenseIndependence } from "../healthShared/fsaCashAuthority.js";
import { ownsHouseholdPension } from "../../retirement/benefits/pensionOriginalBinding/household.js";
import { ownsHouseholdFixedIncome } from "../../fixedIncome/household.js";
import { ownsLifecycleCash } from "../retirementLifecycle/observation.js";

const participantId = "d2_medicare_routes";
const participantVersion = "medicare-routes/v1";

export interface MixedMedicareRouteConfiguration {
  readonly requiresModelSource?: true;
  readonly canonicalMemberIds?: readonly string[];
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
  exactFields(input, input.requiresModelSource === true ? ["scope", "descriptors", "requiresModelSource", "canonicalMemberIds"] : ["scope", "descriptors"]);
  if (input.requiresModelSource === true && (!input.canonicalMemberIds?.length ||
      new Set(input.canonicalMemberIds).size !== input.canonicalMemberIds.length)) fail("Expected the canonical household member inventory");
  validateMedicareRouteRunScopeReference(input.scope);
  const descriptors = [...dense(input.descriptors)];
  for (const descriptor of descriptors) nativeMonthInput(descriptor, undefined, true);
  descriptors.sort((a, b) => a.monthKey < b.monthKey ? -1 : a.monthKey > b.monthKey ? 1 : 0);
  if (!descriptors.length || new Set(descriptors.map(descriptor => descriptor.monthKey)).size !== descriptors.length)
    fail("Expected one descriptor per configured household month");
  const configuration = immutableConfiguration({ scope: input.scope, descriptors,
    ...(input.requiresModelSource === true ? { requiresModelSource: true as const, canonicalMemberIds: [...input.canonicalMemberIds!].sort() } : {}) });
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
  ssaMedicareExecution: { dependency: "tax_independent" as const, status: "complete" as const, diagnostics: [] } });
const bankCapabilities = immutableConfiguration(taxOutputCapabilities(bankDiagnostics));

export function mixedMedicareOverlapGuard(frontier: NonNullable<ReturnType<typeof indexHouseholdMedicareFrontier>>,
  context: RunContext, executable: ExecutableHouseholdProjection, participants: readonly HouseholdKernelParticipant[],
  opening: AuthoritativeState) {
  const memberMonths = new Set<string>();
  const inventoryMembers = new Map<string, Set<string>>();
  const expenseLineage = new Set<string>();
  const expenseIds = new Set<string>(), recurrences = new Set<string>(), originalIds = new Set<string>();
  const legacyExpenses = new Map<string, RecurringExpenseStream>();
  const monthOf = ({ reference }: MedicareRouteMonthDescriptor) => reference.query.period.start.slice(0, 7);
  const selectedMonths = new Set(frontier.descriptors.map(monthOf));
  const originalKey = (original: { publisherId: string; sourceId: string }) => JSON.stringify([original.publisherId, original.sourceId]);
  if (new Set(participants.map(participant => participant.id)).size !== participants.length)
    fail("Mixed Medicare requires unique household participant identities");
  const include = (descriptor: MedicareRouteMonthDescriptor, person: string) =>
    memberMonths.add(medicareRouteMonth(descriptor.reference.query.householdId, person, monthOf(descriptor)));
  for (const descriptor of frontier.descriptors) for (const id of frontier.expenseLineage(descriptor.monthKey)) expenseLineage.add(id);
  for (const { descriptor, due } of frontier.configuredEvents) {
    if ("record" in due) {
      if (due.record.kind === "inventory") {
        include(descriptor, due.record.personId);
        const members = inventoryMembers.get(descriptor.monthKey) ?? new Set<string>();
        members.add(due.record.personId);
        inventoryMembers.set(descriptor.monthKey, members);
      }
    } else if (due.kind === "ssa") include(descriptor, due.payment.payable.recipientId);
    else {
      include(descriptor, due.expense.witness.beneficiary);
      expenseIds.add(due.expense.expenseId);
      recurrences.add(due.recurrenceId);
      originalIds.add(originalKey(due.expense.witness.original));
    }
  }
  for (const participant of participants) if (isMixedMedicareAuthorityParticipant(participant)) {
    const configuration = participant.economicInputs as MixedMedicareRouteConfiguration;
    if (configuration.requiresModelSource === true && frontier.descriptors.some(descriptor => {
      const members = inventoryMembers.get(descriptor.monthKey);
      return members === undefined || members.size !== configuration.canonicalMemberIds!.length ||
        configuration.canonicalMemberIds!.some(member => !members.has(member));
    })) fail("Selected Medicare month inventory differs from the canonical household members");
  }
  const assertSeparate = (household: string, person: string, date: string) => {
    if (memberMonths.has(medicareRouteMonth(household, person, date)))
      fail("Legacy Medicare work overlaps the independently selected mixed member month");
  };
  for (const receipt of Object.values(opening.ssaMedicarePayments ?? {})) {
    const { householdId, recipientId, paymentAt } = receipt.payable;
    assertSeparate(householdId, recipientId, paymentAt);
  }
  const medicareExpenseKeys = new Set([...expenseLineage, ...expenseIds, ...recurrences]);
  for (const { due } of frontier.configuredEvents) {
    if ("record" in due) continue;
    if (due.kind === "bank") {
      for (const key of [due.expense.claimId, due.expense.occurrenceId, due.expense.witness.original.sourceId]) medicareExpenseKeys.add(key);
    } else for (const request of due.payment.requests) {
      for (const key of [request.terms.receiptId, request.terms.authorizationId, request.terms.premium.evidenceId]) medicareExpenseKeys.add(key);
    }
  }
  const fsaParticipants: HouseholdKernelParticipant[] = [];
  const verifyMedicalExpenses = () => {
    for (const participant of fsaParticipants) verifyFsaCashExpenseIndependence(participant, context, medicareExpenseKeys);
  };
  for (const participant of participants) {
    if (isMixedMedicareAuthorityParticipant(participant)) continue;
    // These factories cannot recognize a Medicare obligation. Their BANK
    // work still participates in the shared cash contention checks.
    if (isConsumerDebtOriginalParticipant(participant) || isCanonicalTaxParticipant(participant) || ownsHouseholdPension(participant) ||
        ownsHouseholdFixedIncome(participant) || ownsLifecycleCash(participant)) continue;
    if (ownsAftertaxPremiumGuard(participant)) continue;
    if (ownsFsaCashParticipant(participant)) {
      fsaParticipants.push(participant);
      continue;
    }
    if (isDomainMechanicsParticipant(participant)) {
      const input = participant.economicInputs as DomainMechanicsInput;
      if (input.operations.every(operation => operation.kind === "sale" &&
        !operation.sourceRefs?.some(ref => expenseLineage.has(ref)))) continue;
      fail("Mixed Medicare can admit independently scheduled investment sales from the canonical mechanism");
    }
    if (isSsaMedicareAuthorityParticipant(participant)) {
      const input = participant.economicInputs as SsaMedicareInput;
      for (const { payable } of input.payments) assertSeparate(payable.householdId, payable.recipientId, payable.paymentAt);
      for (const event of input.nativePayments ?? []) assertSeparate(input.householdId, event.personId, event.eventAt);
      for (const pin of input.nonpaymentPins ?? []) assertSeparate(input.householdId, pin.recipientPersonId, pin.eventPeriod.start);
      continue;
    }
    const inventory = medicareBankInventory(participant);
    if (!isOwnedHouseholdCallbackParticipant(participant) || inventory === undefined)
      fail("Mixed Medicare requires independently owned canonical participants");
    if (inventory!.some(month => memberMonths.has(month))) fail("Legacy BANK inventory overlaps the mixed member month");
    for (const stream of medicareBankExpenseInventory(participant) ?? []) {
      if (legacyExpenses.has(stream.id)) fail("Conflicting legacy BANK expense ownership");
      legacyExpenses.set(stream.id, stream);
    }
  }
  verifyMedicalExpenses();
  const flows = executable.cashFlowInput;
  const wageSources = new Set<string>(), wageStreams = new Set<string>();
  for (const wage of flows?.incomes ?? []) {
    if (wage.householdWageSource === undefined) continue;
    const source = originalKey(wage.householdWageSource.original);
    if (wageSources.has(source) || wageStreams.has(wage.id)) fail("Duplicate qualified wage source or stream in mixed Medicare");
    wageSources.add(source);
    wageStreams.add(wage.id);
  }
  const verifyWages = (entries: typeof frontier.configuredEvents) => {
    if (flows === undefined || flows.incomes.length === 0) return;
    for (const { due } of entries) {
      if ("record" in due || due.kind !== "ssa") continue;
      const payable = due.payment.payable;
      if (flows.incomes.some(stream => stream.ownerId === payable.householdId && stream.start <= payable.paymentAt &&
        (stream.end === undefined || payable.paymentAt < stream.end))) fail("Household income cannot prove a distinct source from SSA");
      recheckDistinctWages(flows.incomes, payable, true, context);
    }
  };
  const expenses = new Map(flows?.expenses.map(stream => [String(stream.id), stream] as const));
  return Object.freeze({
    verifyWages(period?: Period) {
      if (flows?.incomes.length) verifyWages(period === undefined ? frontier.configuredEvents : frontier.events(period));
      if (period === undefined) verifyMedicalExpenses();
    },
    checkExpenses(work: readonly { readonly streamId: string; readonly descriptor: HouseholdWorkDescriptor }[]) {
      if (flows === undefined) return;
      for (const { streamId, descriptor } of work) {
        if (descriptor.operationClass !== "cash_expense_settlement") continue;
        const stream = expenses.get(streamId);
        if (stream === undefined) fail("Mixed Medicare requires the actual prepared expense stream");
        const source = stream!.householdExpenseSource;
        const date = descriptor.sequencingInstant;
        const legacy = legacyExpenses.get(streamId);
        const ownedLegacy = legacy !== undefined && canonicalSerialize(legacy) === canonicalSerialize(stream);
        if (expenseIds.has(streamId) || recurrences.has(stream!.primitiveIds.recurrence) ||
          descriptor.traceRefs.some(ref => expenseLineage.has(ref.traceId)) ||
          source !== undefined && (originalIds.has(originalKey(source.original)) || source.original.family === "medicare" &&
            memberMonths.has(medicareRouteMonth(flows.householdId, source.beneficiary, date))) ||
          source === undefined && !ownedLegacy && selectedMonths.has(date.slice(0, 7)) && (stream!.ownerId === flows.householdId ||
            memberMonths.has(medicareRouteMonth(flows.householdId, stream!.ownerId, date))))
          fail("Expense stream overlaps or cannot establish independence from the mixed Medicare original");
      }
    },
  });
}

export function assertMixedMedicareCashContention(work: readonly HouseholdWorkDescriptor[]): void {
  const access = new Map<string, HouseholdWorkDescriptor>();
  for (const descriptor of work) for (const { accountId } of descriptor.resourceAccesses) {
    const key = JSON.stringify([descriptor.sequencingInstant, accountId]);
    const prior = access.get(key);
    if (prior && prior !== descriptor && (prior.domain === "medicare_routes" || descriptor.domain === "medicare_routes"))
      fail("Same-instant Medicare BANK work requires authenticated source ordering");
    access.set(key, descriptor);
  }
}

/** Work prepared from the state-owned source inventory. The execution
 * callbacks invoke the existing actual transitions on each candidate. */
export function prepareMixedMedicareOperations(
  frontier: NonNullable<ReturnType<typeof indexHouseholdMedicareFrontier>>,
  context: RunContext, period: Period, tier: "summary" | "detail", modelBoundTax = false,
): PreparedOperationParticipant<HouseholdOperationFacts> {
  if (!isQualifiedHouseholdMedicareFrontier(frontier, context))
    fail("Mixed Medicare scheduling requires the state-owned frontier and exact original run");
  const { runId, scenarioId, asOf, dataCutoff, baseCurrency } = context;
  const zero = Money.zero(baseCurrency);
  const events = frontier.events(period);
  const ssaMembers = new Set(events.flatMap(({ due }) => !("record" in due) && due.kind === "ssa" ? [due.payment.payable.recipientId] : []));
  return { id: participantId, operations: events.map(({ descriptor: month, due }) => {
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
          semanticEffectType: "expense-recognition", economicTargetId: domainId("expense", due.expense.expenseId),
        }),
      } : {}),
    });
    return { descriptor, execute: (opening: OperationState): OperationResult<HouseholdOperationFacts> => {
      frontier.assertCandidate(opening.state, period.start);
      if ("record" in due) {
        const inventory = due.record.kind === "inventory" ? due.record : undefined;
        const missing = modelBoundTax && inventory !== undefined && inventory.ssaNonpayment === undefined && !ssaMembers.has(inventory.personId);
        const diagnostics = missing ? [taxDiagnostic("ssa_source_coverage", "The selected member month lacks independently sourced SSA payment or nonpayment coverage.", undefined, inventory!.personId)] : [];
        return { ...opening, state: stageMixedMedicareNonmonetaryDue(opening.state, month, { ...qualification, key: due.key }),
          facts: missing ? { taxDiagnostics: diagnostics, outputCapabilities: { ...taxOutputCapabilities(diagnostics),
            ssaGrossSchedule: { dependency: "tax_independent", status: "incomplete", diagnostics } } } : {} };
      }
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
        outstandingExpenseObligations: outstandingExpenseClaimsAmount(state, baseCurrency),
        diagnostics: bank?.funding.issues ?? [], constraintOutcomes: bank ? [bank.funding.outcome] : [],
        liquidityShortfalls: bank?.funding.liquidityShortfall ? [bank.funding.liquidityShortfall] : [],
      };
      const complete = { dependency: "tax_independent" as const, status: "complete" as const, diagnostics: [] };
      const ssaWithholding: TaxOutputCapabilities = ssa?.record.payable.taxWithholding.status === "verified_positive" ? {
        ssaWithholdingCredit: complete } : { verifiedZeroSsaWithholding: complete };
      const facts = { outputCapabilities: ssa ? { ...(modelBoundTax ? { ssaMedicareExecution: complete } : ssaCapabilities), ...ssaWithholding } : bankCapabilities,
        taxDiagnostics: ssa ? modelBoundTax ? [] : ssaDiagnostics : bankDiagnostics, traceRefs };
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
