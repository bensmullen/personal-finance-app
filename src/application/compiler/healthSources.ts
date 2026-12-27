import type { PortableModelEnvelope } from "../../model/modelVersion.js";
import { canonicalSerialize, createRunContext, type RunContext } from "../../simulation/run.js";
import { createRunBoundFsaCashParticipant, selectedHealthPremiumInventory, type FsaCashRunReference,
  type SelectedHealthPremiumInventory } from "../../simulation/d2/integration/fsaCash/index.js";
import { modeledPayrollKey, withoutModeledPayroll } from "../../simulation/d2/integration/householdWages/modeledPayroll.js";
import { qualifySelectedHouseholdWage, wageStreamOriginal, type HouseholdWageSourceRef } from "../../simulation/d2/integration/householdWages/index.js";
import { qualifyHouseholdPayrollHealth } from "../../simulation/d2/health/premiums/payrollBinding/index.js";
import { attachAftertaxPremiums, qualifySelectedAftertaxPremium, type ConfirmedPremium, type PremiumRepresentation } from "../../simulation/d2/integration/aftertaxPremiums/index.js";
import { proposePremiums, type PremiumProposal, type PremiumRequest, type PremiumSource } from "../../simulation/d2/health/premiums/index.js";
import { compileHouseholdKernel, immutableConfiguration } from "../../simulation/r3/compiledHousehold.js";
import { domainId } from "../../identity/index.js";
import { civilDate, instant, utcMonthlyOccurrences, utcMonthlyPeriods } from "../../time/index.js";
import { Money } from "../../values/index.js";
import type { ExecutableHouseholdProjection, HouseholdKernelParticipant } from "../../simulation/householdExecution.js";
import type { RecurringExpenseStream } from "../../simulation/verticalSlice2.js";
import { canonicalId, EXACT_DECIMAL, objects, resolveHouseholdScope } from "./shared.js";
import { ValidationError } from "../../diagnostics/index.js";

export type { FsaCashRunReference };

export interface SelectedFsaRunBinding {
  readonly version: "selected-fsa-run/v1";
}
interface SelectedFsaRun {
  readonly context: RunContext;
  readonly modelFingerprint: string;
  readonly reference: FsaCashRunReference;
  readonly members: readonly string[];
  readonly participant: HouseholdKernelParticipant;
  readonly premiums?: SelectedHealthPremiumInventory;
  readonly policies: ReadonlySet<string>;
}
const selectedRuns = new WeakMap<SelectedFsaRunBinding, SelectedFsaRun>();
const invalid = (): never => {
  throw new ValidationError({ severity: "error", code: "FSA_CASH_RUN_SCOPE_INVALID", entityType: "household_projection",
    message: "FSA cash requires the selected canonical household and scenario." });
};
const invalidPremium = (message: string): never => { throw new ValidationError({ severity: "error", code: "HEALTH_PREMIUM_RUN_SCOPE_INVALID",
  entityType: "household_projection", message }); };

function verifyDistinctExpenses(proposal: PremiumProposal, representations: readonly PremiumRepresentation[] | undefined,
  expenses: readonly RecurringExpenseStream[], context: RunContext): void {
  const month = utcMonthlyPeriods(instant(`${proposal.effectiveAt.slice(0, 7)}-01T00:00:00.000Z`), 1)[0]!;
  for (const expense of expenses.filter(expense => expense.start < month.end && (expense.end === undefined || expense.end > month.start))) {
    const distinct = representations?.filter(row => row.operationId === proposal.operationId && row.streamId === expense.id &&
      row.relationship === "distinct_obligation" && row.quoteId === proposal.quoteId &&
      row.evidence.projectionStatus === "verified" && row.evidence.asOf <= context.dataCutoff.slice(0, 10) &&
      row.evidence.start <= month.start.slice(0, 10) && row.evidence.endExclusive >= month.end.slice(0, 10) &&
      row.evidence.ruleSnapshotId === row.streamSourceTraceId && row.streamSourceTraceId !== proposal.source.ruleSnapshotId &&
      expense.sourceTraceRefs?.some(ref => ref.traceId === row.streamSourceTraceId) &&
      !expense.sourceTraceRefs?.some(ref => [proposal.quoteId, proposal.source.ruleSnapshotId].includes(ref.traceId)));
    if (distinct?.length !== 1) return invalidPremium("Overlapping generic expense lacks independent proof of distinction from the selected premium.");
  }
}

const verifyPremiumSelection = (model: PortableModelEnvelope, inventory: SelectedHealthPremiumInventory,
  context: RunContext, householdId: string, members: readonly string[]): ReadonlySet<string> => {
  const { request, policies, events, wages } = inventory;
  const same = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
  const known = (s: PremiumSource) => s.projectionStatus === "verified" && s.asOf <= context.dataCutoff.slice(0, 10);
  if (request.householdId !== householdId || !same([...request.memberIds].sort(), members) ||
      request.period.start !== context.simulationStart.slice(0, 10) || request.period.endExclusive !== context.simulationEnd.slice(0, 10))
    return invalidPremium("Health quote catalog must cover the exact selected household and horizon.");
  const rows = objects(model, "Insurance").filter(row => row.insurance_type === "health");
  const links = objects(model, "CoverageLink");
  const linkedSalaries = new Map<string, string>();
  if (links.length !== (model.objects.CoverageLink ?? []).length ||
      new Set(links.map(link => link.policy)).size !== links.length ||
      links.some(link => link.version !== 1 || !rows.some(row => row.insurance_id === link.policy)))
    return invalidPremium("Review the saved paycheck and employer links for each health policy.");
  if (rows.length !== policies.length || policies.length !== request.coverages.length ||
      new Set(policies.map(row => row.policyId)).size !== policies.length ||
      new Set(policies.map(row => row.coverageId)).size !== policies.length)
    return invalidPremium("Every canonical health policy requires one independently selected coverage.");
  for (const policy of policies) {
    const row = rows.find(row => row.insurance_id === policy.policyId);
    const coverage = request.coverages.find(coverage => coverage.id === policy.coverageId);
    const accountId = coverage?.route.kind === "aftertax_bank" ? coverage.route.sourceAccountId : undefined;
    const account = accountId === undefined ? undefined : objects(model, "Account").find(account => account.account_id === accountId);
    if (!row || canonicalId(row, "insurance_id") !== policy.policyId || !coverage || policy.policyFingerprint !== modeledPayrollKey(row) ||
        coverage.planFamily !== "health_insurance" || coverage.medicare ||
        !["aftertax_bank", "pretax_payroll"].includes(coverage.route.kind) || row.owner_id !== coverage.route.payerId ||
        !members.includes(coverage.route.payerId) || coverage.memberIds.some(member => !members.includes(member)) ||
        (coverage.route.kind === "aftertax_bank" ? row.premium_account_id !== coverage.route.sourceAccountId || !account ||
          !["checking", "savings"].includes(String(account.account_type)) || account.currency !== context.baseCurrency.code ||
          (account.owner_id !== coverage.route.payerId && account.owner_id !== householdId) : row.premium_account_id != null) ||
        row.start_date !== coverage.start || row.end_date !== coverage.endExclusive ||
        row.premium_frequency !== coverage.quote.schedule.frequency || coverage.quote.schedule.interval !== 1 ||
        row.insured_person_id != null && !coverage.memberIds.includes(String(row.insured_person_id)) ||
        row.provider != null && (typeof row.provider !== "string" || row.provider !== policy.provider) ||
        row.policy_number != null && (typeof row.policy_number !== "string" || row.policy_number !== policy.policyNumber) ||
        row.policy_family != null && row.policy_family !== "health_insurance" || row.death_event_id != null || row.benefit_account_id != null ||
        row.claim_probability_model_id != null || row.claim_effect_ids != null && (!Array.isArray(row.claim_effect_ids) || row.claim_effect_ids.length > 0) ||
        typeof row.premium !== "string" || !EXACT_DECIMAL.test(row.premium) || !["gross", "member"].includes(policy.premiumBasis) ||
        !Money.parse(row.premium, context.baseCurrency).equals(coverage.quote[policy.premiumBasis]) ||
        ![coverage.quote.source, coverage.route.evidence, ...coverage.eligibility.map(row => row.evidence)].every(known))
      return invalidPremium("Canonical health policy, quote, owner, schedule or BANK original differs from the selected coverage.");
    const link = links.find(item => item.policy === policy.policyId);
    if (link) {
      // The simple policy editor records the member cost. Its contextual
      // links can constrain selection but cannot supply a wage or a quote.
      if (policy.premiumBasis !== "member" || link.employer !== undefined &&
          (typeof link.employer !== "string" || !/^(?:0|[1-9]\d{0,14})(?:\.\d{1,2})?$/.test(link.employer) ||
            !Money.parse(link.employer, context.baseCurrency).equals(coverage.quote.employer)))
        return invalidPremium("Review your share and the employer share against the insurer quote.");
      if (coverage.route.kind === "pretax_payroll") {
        if (typeof link.salary !== "string" || !objects(model, "Income").some(income =>
          income.income_id === link.salary && income.owner_id === coverage.route.payerId && income.income_type === "salary"))
          return invalidPremium("Choose the covered payer’s salary for the payroll premium.");
        linkedSalaries.set(coverage.id, link.salary);
      } else if (link.salary !== undefined) return invalidPremium("A bank premium cannot also use payroll.");
    }
  }
  if (!request.coordination.every(row => known(row.evidence))) return invalidPremium("Health coverage coordination is not verified at the selected cutoff.");
  const quoted = proposePremiums(request);
  const due = quoted.proposals.filter(proposal => proposal.memberAmount.isPositive() && proposal.expectedSettlementRoute.kind === "aftertax_bank");
  if (quoted.diagnostics.some(row => row.affectedOutput === "quoted_premium") || due.length !== events.length)
    return invalidPremium("Selected health premium inventory lacks the complete positive due quote set.");
  for (const proposal of due) {
    const event = events.find(row => row.operationId === proposal.operationId);
    if (!event || event.context.eventAt.slice(0, 10) !== proposal.effectiveAt || event.context.personId !== proposal.payerId)
      return invalidPremium("Selected health premium due identity differs from the quoted occurrence.");
    const original = qualifySelectedAftertaxPremium(event.source, { ...event.context, runId: context.runId, asOf: context.asOf,
      dataCutoff: context.dataCutoff, householdId: domainId("household", householdId), direction: "debit" });
    if (!same(original.confirmation.proposal, proposal)) return invalidPremium("Independent premium occurrence differs from the selected quote catalog.");
  }
  const payrollPremiums = wages.filter(wage => wage.premiumOperationId !== undefined);
  const salaries = objects(model, "Income").filter(row => row.income_type === "salary" && members.includes(String(row.owner_id)));
  const actualSalaryIds = new Set(wages.map(wage => wage.incomeId));
  const modeledSalaryIds = new Set(inventory.modeledSalaries.map(wage => wage.incomeId));
  if (modeledSalaryIds.size !== inventory.modeledSalaries.length || salaries.length !== actualSalaryIds.size + modeledSalaryIds.size ||
      salaries.some(row => actualSalaryIds.has(String(row.income_id)) === modeledSalaryIds.has(String(row.income_id))) ||
      inventory.modeledSalaries.some(wage => {
        const row = salaries.find(income => income.income_id === wage.incomeId);
        return !row || wage.incomeFingerprint !== modeledPayrollKey(row);
      })) return invalidPremium("Every canonical salary requires an independently selected original or modeled-only designation.");
  for (const wage of wages) {
    const income = objects(model, "Income").find(row => row.income_id === wage.incomeId);
    if (!income || income.income_type !== "salary" || income.owner_id !== wage.context.personId ||
        wage.incomeFingerprint !== modeledPayrollKey(income))
      return invalidPremium("Selected employer original must bind the exact canonical salary row.");
  }
  if (new Set(payrollPremiums.map(wage => wage.premiumOperationId)).size !== payrollPremiums.length ||
      wages.some(wage => (wage.source.health !== undefined) !== (wage.premiumOperationId !== undefined) ||
        (wage.source.health !== undefined) !== (wage.premiumOriginal !== undefined)) ||
      quoted.proposals.some(proposal => proposal.expectedSettlementRoute.kind === "pretax_payroll" && proposal.memberAmount.isPositive() &&
        !payrollPremiums.some(wage => wage.premiumOperationId === proposal.operationId)))
    return invalidPremium("Selected payroll premium inventory omits or duplicates the quoted expense.");
  for (const wage of payrollPremiums) {
    const proposal = quoted.proposals.find(proposal => proposal.operationId === wage.premiumOperationId);
    if (!proposal || proposal.expectedSettlementRoute.kind !== "pretax_payroll" || !wage.source.health ||
        linkedSalaries.has(proposal.coverageId) && linkedSalaries.get(proposal.coverageId) !== wage.incomeId ||
        wage.context.personId !== proposal.payerId || wage.context.eventAt.slice(0, 10) !== proposal.effectiveAt)
      return invalidPremium("Selected payroll premium does not bind the quoted member and occurrence.");
    const original = qualifyHouseholdPayrollHealth(wage.source.health, { ...wage.context, runId: context.runId, asOf: context.asOf,
      dataCutoff: context.dataCutoff, householdId: domainId("household", householdId), direction: "credit" },
      wage.source.fsa === undefined ? undefined : "fsa_payroll");
    if (!same(original.premiumProposal, proposal) || !same(original.witness.original, wage.premiumOriginal) ||
        original.payrollHealth.deduction.source.incomeId !== wage.incomeId ||
        original.employmentId !== proposal.expectedSettlementRoute.employmentId)
      return invalidPremium("Independent paycheck premium differs from the selected quote and employment.");
  }
  return new Set(policies.map(row => row.policyId));
};

function bindSelectedWages(executable: ExecutableHouseholdProjection, inventory: SelectedHealthPremiumInventory,
  context: RunContext, householdId: string): ExecutableHouseholdProjection {
  if (inventory.wages.length === 0) return executable;
  const cash = executable.cashFlowInput;
  if (!cash) return invalidPremium("Selected signed wage occurrences require the canonical payroll writer.");
  const byIncome = new Map<string, SelectedHealthPremiumInventory["wages"][number][]>();
  const quotes = new Map(proposePremiums(inventory.request).proposals.map(proposal => [proposal.operationId, proposal]));
  for (const wage of inventory.wages) {
    const events = byIncome.get(wage.incomeId) ?? [];
    events.push(wage);
    byIncome.set(wage.incomeId, events);
  }
  const incomes = cash.incomes.map(stream => {
    const selected = byIncome.get(stream.id);
    if (!selected) return stream;
    byIncome.delete(stream.id);
    if (stream.householdWageSource !== undefined)
      return invalidPremium("Selected wage cannot replace another independent wage source.");
    const employmentEvents = cash.events.filter(event => event.targetId === stream.id);
    const dues = utcMonthlyOccurrences(stream.recurrence.anchor, { start: context.simulationStart, end: context.simulationEnd }, "skip")
      .filter(at => at >= stream.start && (stream.end === undefined || at < stream.end) &&
        employmentEvents.every(event => event.kind === "activation" ? at >= event.effectiveAt : at < event.effectiveAt));
    const ordered = [...selected].sort((a, b) => a.context.eventAt.localeCompare(b.context.eventAt));
    if (canonicalSerialize(dues) !== canonicalSerialize(ordered.map(wage => wage.context.eventAt)))
      return invalidPremium("Selected original wage dates do not cover the actual recurring salary stream.");
    const originalStream = wageStreamOriginal({ ...withoutModeledPayroll(stream),
      ...(employmentEvents.length === 0 ? {} : { employmentEvents }) });
    const signed = ordered.map(wage => {
      if (wage.context.personId !== stream.ownerId || wage.context.bankAccountId !== stream.depositAccountId)
        return invalidPremium("Selected original wage does not bind the actual salary owner and receiving BANK.");
      const { evidence, journalKind } = qualifySelectedHouseholdWage(wage.source, originalStream, { ...wage.context, runId: context.runId,
        asOf: context.asOf, dataCutoff: context.dataCutoff, householdId: domainId("household", householdId), direction: "credit" });
      const bank = executable.reconciledOpeningState.accounts[stream.depositAccountId];
      if (!bank || bank.ownerId !== (evidence.route.personOwnerId ?? householdId) || bank.kind !== evidence.route.accountKind)
        return invalidPremium("Selected signed wage BANK owner or classification differs from its original.");
      if (wage.premiumOperationId !== undefined) {
        const proposal = quotes.get(wage.premiumOperationId);
        const witness = evidence.originals.find(row => row.original.family === "payroll_health");
        if (!proposal || !witness || canonicalSerialize(witness.original) !== canonicalSerialize(wage.premiumOriginal))
          return invalidPremium("Selected payroll premium lost its original coverage.");
        verifyDistinctExpenses(proposal, wage.representations, cash.expenses, context);
      }
      const noElections = wage.source.health === undefined && wage.source.fsa === undefined &&
        !stream.payrollContributions?.length && !stream.payrollWithholding?.length;
      return journalKind === "payroll_income" && noElections ? { ...wage, source: { ...wage.source, journalKind } } : wage;
    });
    const first = signed[0]!;
    const source: HouseholdWageSourceRef = signed.length === 1 && employmentEvents.length === 0 ? first.source : immutableConfiguration({
      version: "household-wage-source/v2" as const, original: first.source.original, bank: first.source.bank, firstAt: first.context.eventAt,
      installments: Object.fromEntries(signed.map(wage => [wage.context.eventAt, wage.source])),
    });
    return { ...originalStream, householdWageSource: source };
  });
  if (byIncome.size !== 0) return invalidPremium("Selected wage original is absent from the actual canonical income streams.");
  return { ...executable, cashFlowInput: { ...cash, incomes } };
}

/** Issue only for actual selected execution. An application request carries a
 * source address; only the independently qualified factory supplies member
 * admission and the executable participant. */
export function qualifySelectedFsaRun(model: PortableModelEnvelope, reference: FsaCashRunReference | undefined,
  context: RunContext): SelectedFsaRunBinding | undefined {
  if (reference === undefined || reference.version === "fsa-cash-run-reference/v1") return undefined;
  const scope = resolveHouseholdScope(model);
  if (scope.status !== "compiled") return invalid();
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = createRunContext(context);
  const modelFingerprint = modeledPayrollKey(model);
  const members = [...scope.value.memberIds].sort();
  const participant = createRunBoundFsaCashParticipant({ reference, scope: {
    run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd }, modelFingerprint,
    householdId: scope.value.householdId, memberIds: members,
  } });
  const binding: SelectedFsaRunBinding = Object.freeze({ version: "selected-fsa-run/v1" });
  const premiums = selectedHealthPremiumInventory(participant);
  let policies: ReadonlySet<string> = new Set<string>();
  if (premiums !== undefined) try {
    policies = verifyPremiumSelection(model, premiums, context, scope.value.householdId, members);
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    return invalidPremium(error instanceof Error ? error.message : "Selected health premium originals unavailable.");
  }
  selectedRuns.set(binding, { reference: Object.freeze({ ...reference }), context: createRunContext(context),
    modelFingerprint, members: Object.freeze(members), participant, policies, ...(premiums === undefined ? {} : { premiums }) });
  return binding;
}

export function selectedFsaRunMembers(model: PortableModelEnvelope, reference: FsaCashRunReference | undefined,
  binding: SelectedFsaRunBinding | undefined): readonly string[] {
  if (binding === undefined) return [];
  const selected = selectedRuns.get(binding);
  if (!selected || !reference || selected.modelFingerprint !== modeledPayrollKey(model) ||
      canonicalSerialize(selected.reference) !== canonicalSerialize(reference)) return invalid();
  return selected.members;
}
export function selectedFsaRunParticipant(binding: SelectedFsaRunBinding | undefined): HouseholdKernelParticipant | undefined {
  if (binding === undefined) return undefined;
  return selectedRuns.get(binding)?.participant ?? invalid();
}

/** Domain compilation may relinquish only a policy owned by the genuine
 * selected-run token for this exact model. */
export function selectedHealthPolicyOwnership(model: PortableModelEnvelope, binding: SelectedFsaRunBinding | undefined): (policyId: string) => boolean {
  if (binding === undefined) return () => false;
  const selected = selectedRuns.get(binding);
  if (!selected || selected.modelFingerprint !== modeledPayrollKey(model)) return invalid();
  return policyId => selected.policies.has(policyId);
}

export function bindFsaCashForRun(model: PortableModelEnvelope, reference: FsaCashRunReference,
  executable: ExecutableHouseholdProjection, context: RunContext, binding?: SelectedFsaRunBinding): ExecutableHouseholdProjection {
  const scope = resolveHouseholdScope(model);
  if (scope.status !== "compiled" || executable.scenarioIdentity !== context.scenarioId)
    return invalid();
  if (binding !== undefined) {
    selectedFsaRunMembers(model, reference, binding);
    const selected = selectedRuns.get(binding)!;
    if (canonicalSerialize(selected.context) !== canonicalSerialize(context)) return invalid();
    const bound = executable.participants?.includes(selected.participant) ? executable :
      { ...executable, participants: [...(executable.participants ?? []), selected.participant] };
    if (selected.premiums === undefined) return bound;
    for (const proposal of proposePremiums(selected.premiums.request).proposals.filter(quote => quote.memberAmount.isZero())) {
      const wage = selected.premiums.wages.find(row => row.premiumOperationId === proposal.operationId);
      verifyDistinctExpenses(proposal, wage?.representations ?? selected.premiums.zeroRepresentations, bound.cashFlowInput?.expenses ?? [], context);
    }
    const withWages = bindSelectedWages(bound, selected.premiums, context, scope.value.householdId);
    if (!selected.premiums.events.length) return withWages;
    if (!withWages.cashFlowInput) return invalidPremium("Selected health premiums require the canonical cash flow writer.");
    let kernel = compileHouseholdKernel(withWages, context.simulationStart, context);
    const groups = new Map<string, { request: PremiumRequest; confirmed: ConfirmedPremium[]; representations: PremiumRepresentation[] }>();
    for (const event of [...selected.premiums.events].sort((a, b) => a.operationId.localeCompare(b.operationId))) {
      const original = qualifySelectedAftertaxPremium(event.source, { ...event.context, runId: context.runId, asOf: context.asOf,
        dataCutoff: context.dataCutoff, householdId: domainId("household", scope.value.householdId), direction: "debit" });
      const key = modeledPayrollKey(original.request);
      const group = groups.get(key) ?? { request: original.request, confirmed: [], representations: [] };
      group.confirmed.push({ ...original.confirmation, householdExpenseSource: event.source });
      group.representations.push(...event.representations);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const attached = attachAftertaxPremiums({ kernel, runContext: context, asOf: civilDate(context.asOf.slice(0, 10)),
        recognitionProof: "household-domain-posting/v4", ...group });
      if (attached.netCashCoverage !== "complete" || attached.admittedOperationIds.length !== group.confirmed.length)
        return invalidPremium("Selected health expense could not bind the actual canonical BANK and representation.");
      kernel = attached.kernel;
    }
    return { ...kernel.executable, executionKernel: kernel };
  }
  if (reference.version !== "fsa-cash-run-reference/v1") return invalid();
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = createRunContext(context);
  const participant = createRunBoundFsaCashParticipant({ reference, scope: {
    run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd }, modelFingerprint: modeledPayrollKey(model),
    householdId: scope.value.householdId, memberIds: [...scope.value.memberIds].sort(),
  } });
  return { ...executable, participants: [...(executable.participants ?? []), participant] };
}
