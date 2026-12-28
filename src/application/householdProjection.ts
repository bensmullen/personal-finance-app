import { modeledPlanPolicies } from "./planCompensation.js";
import { ValidationError, createPerformanceSession, type PerformanceObserver, type PerformanceSession, type ValidationIssue } from "../diagnostics/index.js";
import { contributionCapacityReadModel } from "./compiler/contributionReadModel.js";
import { mortgageFundingContext } from "./compiler/mortgageFundingPresentation.js";
import type {
  LiquidityShortfall,
  AllOrNothingLiquidityShortfall,
} from "../funding/index.js";
import type { PortableModelEnvelope } from "../model/modelVersion.js";
import {
  scenarioId as makeScenarioId,
  type ScenarioId,
} from "../model/scenario.js";
import {
  applyVerticalSlice2Scenario,
  applyVerticalSlice3Scenario,
  applyVerticalSlice4Scenario,
  deriveAppliedRuleDifferences,
  deriveRelatedScenarioDifferenceIds,
  deriveScenarioConfigurationDifferences,
  resolveScenario,
  type ExecutableScenario,
  type ResolvedScenario,
  type ScenarioConfigurationDifference,
} from "../simulation/scenario.js";
import {
  runHouseholdForecastSummary,
  replayHouseholdForecastWindow,
  compileHouseholdKernel,
  applyHouseholdExecutionOverlay,
  observeHouseholdForecastSources,
  householdReplayTerminalRoot,
  type HouseholdForecastSummaryResult,
  type ExecutableHouseholdProjection,
} from "../simulation/householdExecution.js";
import {
  canonicalSerialize,
  createInputFingerprint,
  createRunContext,
  runId,
  scenarioId,
  type RunContext,
} from "../simulation/run.js";
import type { CalculationTraceRef } from "../lineage/index.js";
import { mergeTraceRefs, createReplayTraceAnchor, resolveReplayTraceAnchors } from "../lineage/index.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact, registerModeledPayrollReplayAuthority, hasBoundConsumerDebt, hasBoundRetirementBenefits, hasBoundFixedIncome, hasBoundRetirementCash, type ModeledPayrollReplayBasis } from "../simulation/r3/replayArtifact.js";
import { createHouseholdEducationCashParticipant, createHouseholdEducationRothParticipant, createHouseholdRetirementCashParticipant,
  createHouseholdIraCloseoutParticipant, createHouseholdIraConversionParticipant, createHouseholdWorkplaceCashParticipant,
  hasSelectedLifecycleSource, retirementCashSelection } from "./compiler/retirementSources.js";
import { educationCashSelection, educationRothSelection } from "../simulation/d2/integration/retirementLifecycle/educationSelection.js";
import { workplaceCashSource } from "../simulation/d2/integration/retirementLifecycle/workplaceSelection.js";
import { iraConversionSelection } from "../simulation/d2/integration/retirementLifecycle/iraConversionSelection.js";
import { iraCloseoutSelection } from "../simulation/d2/integration/retirementLifecycle/iraCloseout.js";
import { bindFsaCashForRun, qualifySelectedFsaRun, type FsaCashRunReference, type SelectedFsaRunBinding } from "./compiler/healthSources.js";
import { selectScenario } from "./compiler/scenarioSelection.js";
import { observeFsaCashRunSources, ownsRunBoundFsaCash, selectedHealthPremiumInventory } from "../simulation/d2/integration/fsaCash/index.js";
import { objects, resolveHouseholdScope } from "./compiler/shared.js";
import { createHouseholdPensionParticipant, observeHouseholdPensionSources, pensionFrontierUnavailable } from "../simulation/d2/retirement/benefits/pensionOriginalBinding/household.js";
import { createHouseholdFixedIncomeParticipant } from "../simulation/d2/fixedIncome/household.js";
import { assertFixedIncomeEventPosition, qualifyFixedIncomeEvent } from "../simulation/d2/fixedIncome/settlementQualification.js";
import { cloneAuthoritativeState, createAuthoritativeState } from "../state/index.js";
import { createSsaMedicareParticipant } from "../simulation/d2/integration/ssaMedicare/index.js";
import { createMixedMedicareRouteParticipant, qualifyMedicareRouteMonthDescriptor } from "../simulation/d2/integration/medicareRoutes/index.js";
import { taxBalanceIds } from "../simulation/tax/contracts.js";
import { registerModeledPayrollCompiler, readModeledIncomeBinding, modeledPayrollKey, withoutModeledPayroll, type ModeledPayrollBinding, type ModeledPayrollReference } from "../simulation/d2/integration/householdWages/modeledPayroll.js";
import { immutableConfiguration } from "../simulation/r3/compiledHousehold.js";
import { restoreHouseholdParticipant } from "../simulation/r3/participantCodec.js";
import { civilDate, instant } from "../time/index.js";
import { Currency, Money, decimal, money } from "../values/index.js";
import {
  compileHouseholdProjection,
  selectedHealthOpeningFailure,
  type CompiledHouseholdProjection,
  type HouseholdProjectionCompilerRequest,
} from "./compiler/householdProjection.js";
import type {
  InvestmentPurchaseExecutionInstruction,
  InvestmentTransferExecutionInstruction,
} from "./compiler/investments.js";
import type { LiabilityExecutionProfile } from "./compiler/liabilities.js";
import { bindConsumerFixedLoans, type ConsumerDebtSourceBinding } from "./compiler/b1Sources.js";
import { createConsumerHelocDrawParticipant } from "../simulation/d2/integration/b1Shared/helocDraw.js";
import { createConsumerCardOriginalParticipant } from "../simulation/d2/integration/b1Shared/cardOriginal.js";
import { legacyConsumerCardOriginalCodec, legacyConsumerHelocDrawCodec, rejectConsumerDebtSource } from "../simulation/d2/integration/b1Shared/references.js";
import type { RetirementTerminationBinding } from "./compiler/cashFlow.js";
import type { CapabilityDiagnostic, CompileResult } from "./compiler/types.js";
import {
  compileExecutableScenario,
  type ExecutableScenarioIntent,
  type ScenarioExecutionScope,
} from "./compiler/scenarios.js";
import { deriveHouseholdClosingMetrics } from "../simulation/householdProjection.js";
import { positionMarketValue } from "../valuation/index.js";
import { utcMonthDifference } from "../time/index.js";
import type { HouseholdContentionPolicy } from "../simulation/intraperiodScheduler.js";
import { compileForecastTaxSettlements, type TaxForecastSettlementSetup } from "./taxForecastSetup.js";
import { createForecastDiagnosticTransport, type ForecastCatalogTable, type ForecastOutputCapabilities, type ForecastDiagnostic } from "./forecastDiagnosticTransport.js";
import { resolveHouseholdOriginalSources } from "./householdSourceSelection.js";
import type { HouseholdSourceSetAddress } from "./householdSourceAddress.js";

/** Canonical capabilities remain accepted for in-process/legacy readers;
 * production read models publish only the explicit compact representation. */
type HouseholdOutputCapabilities = ForecastOutputCapabilities | import("../simulation/tax/contracts.js").TaxOutputCapabilities;
type HouseholdDiagnostic = ForecastDiagnostic<ValidationIssue | CapabilityDiagnostic | import("../simulation/tax/contracts.js").TaxCapabilityDiagnostic>;

export interface PersonalHouseholdSessionExecutionConfiguration {
  readonly originalSourceSet?: HouseholdSourceSetAddress;
  readonly fsaCashSource?: FsaCashRunReference;
  readonly fixedIncomeSources?: HouseholdProjectionCompilerRequest["fixedIncomeSources"];
  readonly retirementCashSource?: HouseholdProjectionCompilerRequest["retirementCashSource"];
  readonly educationCashSource?: HouseholdProjectionCompilerRequest["educationCashSource"];
  readonly educationRothSource?: HouseholdProjectionCompilerRequest["educationRothSource"];
  readonly workplaceCashSource?: HouseholdProjectionCompilerRequest["workplaceCashSource"];
  readonly iraConversionSource?: HouseholdProjectionCompilerRequest["iraConversionSource"];
  readonly iraContributionSource?: HouseholdProjectionCompilerRequest["iraContributionSource"];
  readonly iraCloseoutSource?: HouseholdProjectionCompilerRequest["iraCloseoutSource"];
  readonly benefitSources?: HouseholdProjectionCompilerRequest["benefitSources"];
  readonly openingMode?: HouseholdProjectionCompilerRequest["openingMode"];
  readonly forecastLawPolicy?: "projected_current_law";
  readonly taxSettlementSetup?: TaxForecastSettlementSetup;
  readonly baseCurrency: string;
  readonly asOf: string;
  readonly dataCutoff: string;
  readonly simulationStart: string;
  readonly simulationEnd: string;
  readonly sameInstantCashFlowOrder:
    | "income_before_expense"
    | "expense_before_income";
  readonly cashFlowExecutionAccountId?: string;
  readonly investmentExecutionOwnerId: string;
  readonly investmentTransferInstructions: readonly InvestmentTransferExecutionInstruction[];
  readonly investmentPurchaseInstructions: readonly InvestmentPurchaseExecutionInstruction[];
  readonly liabilityExecutionOwnerId: string;
  readonly liabilityExecutionProfiles: readonly LiabilityExecutionProfile[];
  readonly consumerDebtSources?: readonly ConsumerDebtSourceBinding[];
  readonly retirementBindings: readonly RetirementTerminationBinding[];
  readonly selectedRootScenarioId?: string;
  readonly contentionPolicy?: HouseholdContentionPolicy;
}

export const createHouseholdForecastRequest = (
  configuration: PersonalHouseholdSessionExecutionConfiguration,
  runIdentity: string,
): HouseholdForecastRequest => {
  const months = utcMonthDifference(
    instant(`${configuration.simulationStart}T00:00:00.000Z`),
    instant(`${configuration.simulationEnd}T00:00:00.000Z`),
  );
  const common = {
    baseCurrency: configuration.baseCurrency,
    asOf: configuration.openingMode === "b1-historical-opening/v1" || configuration.fixedIncomeSources?.length || hasSelectedLifecycleSource(configuration)
      ? configuration.simulationStart : configuration.asOf,
    simulationStart: configuration.simulationStart,
    simulationEnd: configuration.simulationEnd,
    months,
    ...(configuration.selectedRootScenarioId === undefined
      ? {}
      : { scenarioId: configuration.selectedRootScenarioId }),
  };
  return Object.freeze({
    asOf: configuration.asOf,
    dataCutoff: configuration.dataCutoff,
    runIdentity: configuration.originalSourceSet?.runId ?? runIdentity,
    compiler: Object.freeze({
      ...(configuration.originalSourceSet === undefined ? {} : { originalSourceSet: immutableConfiguration(configuration.originalSourceSet) }),
      ...(configuration.fsaCashSource === undefined ? {} : { fsaCashSource: immutableConfiguration(configuration.fsaCashSource) }),
      ...(configuration.fixedIncomeSources === undefined ? {} : { fixedIncomeSources: immutableConfiguration(configuration.fixedIncomeSources) }),
      ...(configuration.retirementCashSource === undefined ? {} : { retirementCashSource: retirementCashSelection(configuration.retirementCashSource) }),
      ...(configuration.educationCashSource === undefined ? {} : { educationCashSource: educationCashSelection(configuration.educationCashSource) }),
      ...(configuration.educationRothSource === undefined ? {} : { educationRothSource: educationRothSelection(configuration.educationRothSource) }),
      ...(configuration.workplaceCashSource === undefined ? {} : { workplaceCashSource: workplaceCashSource(configuration.workplaceCashSource) }),
      ...(configuration.iraConversionSource === undefined ? {} : { iraConversionSource: iraConversionSelection(configuration.iraConversionSource) }),
      ...(configuration.iraContributionSource === undefined ? {} : { iraContributionSource: iraConversionSelection(configuration.iraContributionSource) }),
      ...(configuration.iraCloseoutSource === undefined ? {} : { iraCloseoutSource: iraCloseoutSelection(configuration.iraCloseoutSource) }),
      ...(configuration.benefitSources === undefined ? {} : { benefitSources: immutableConfiguration(configuration.benefitSources) }),
      ...(configuration.openingMode === undefined ? {} : { openingMode: configuration.openingMode }),
      ...(configuration.forecastLawPolicy === undefined ? {} : { forecastLawPolicy: configuration.forecastLawPolicy }),
      ...(configuration.taxSettlementSetup === undefined ? {} : { tax: compileForecastTaxSettlements(configuration.taxSettlementSetup, configuration.simulationStart, configuration.simulationEnd) }),
      cashFlow: Object.freeze({
        ...common,
        sameInstantCashFlowOrder: configuration.sameInstantCashFlowOrder,
        ...(configuration.cashFlowExecutionAccountId === undefined
          ? {}
          : { executionAccountId: configuration.cashFlowExecutionAccountId }),
        retirementBindings: Object.freeze([
          ...configuration.retirementBindings,
        ]),
      }),
      investments: Object.freeze({
        ...common,
        executionOwnerId: configuration.investmentExecutionOwnerId,
        transferInstructions: Object.freeze([
          ...configuration.investmentTransferInstructions,
        ]),
        purchaseInstructions: Object.freeze([
          ...configuration.investmentPurchaseInstructions,
        ]),
      }),
      liabilities: Object.freeze({
        ...common,
        executionOwnerId: configuration.liabilityExecutionOwnerId,
        executionProfiles: Object.freeze([
          ...configuration.liabilityExecutionProfiles,
        ]),
        ...(configuration.consumerDebtSources === undefined ? {} : { consumerDebtSources: immutableConfiguration(configuration.consumerDebtSources) }),
      }),
      ...(configuration.contentionPolicy === undefined
        ? {}
        : { contentionPolicy: configuration.contentionPolicy }),
    }),
  });
};

export interface HouseholdForecastRequest {
  readonly compiler: HouseholdProjectionCompilerRequest;
  readonly asOf: string;
  readonly dataCutoff: string;
  readonly runIdentity: string;
}

const readModelSourceAdmissions = new WeakMap<object, () => void>();
const replaySourceSetAdmissions = new WeakMap<RunContext, () => void>();

/** The restore has already reconstructed the model and source-bound kernel.
 * For progress notifications, reread the directory without recompiling it. */
export function observeRestoredHouseholdSourceSet(context: RunContext): void {
  replaySourceSetAdmissions.get(context)?.();
}
const issuedForecastSalaries = new WeakMap<ModeledPayrollReference, ModeledPayrollBinding>();
registerModeledPayrollCompiler("canonical-forecast/v1", reference => issuedForecastSalaries.get(reference));
const issueForecastSalary = (binding: ModeledPayrollBinding): NonNullable<ExecutableHouseholdProjection["cashFlowInput"]>["incomes"][number] => {
  const snapshot = immutableConfiguration(binding), key = modeledPayrollKey(snapshot);
  const reference = immutableConfiguration<ModeledPayrollReference>({ version: "modeled-payroll/v1", issuer: "canonical-forecast/v1", key });
  issuedForecastSalaries.set(reference, snapshot);
  return { ...snapshot.stream, modeledPayroll: reference };
};
type ForecastTemplate = Pick<RunContext, "asOf" | "dataCutoff" | "simulationStart" | "simulationEnd" | "baseCurrency">;
const atMidnight = (date: string) => `${date}T00:00:00.000Z`;
function validateForecastBoundary(compiler: HouseholdProjectionCompilerRequest, run: ForecastTemplate): void {
  const historical = compiler.openingMode === "b1-historical-opening/v1";
  const fixedIncome = (compiler.fixedIncomeSources?.length ?? 0) > 0;
  const retirementCash = hasSelectedLifecycleSource(compiler);
  const boundaries = [compiler.cashFlow, compiler.investments, compiler.liabilities].filter(item => item !== undefined);
  if (boundaries.length === 0 || boundaries.some(item => atMidnight(item.simulationStart) !== run.simulationStart ||
      atMidnight(item.simulationEnd) !== run.simulationEnd || item.baseCurrency !== run.baseCurrency.code)) {
    throw new ValidationError({ severity: "error", code: "HOUSEHOLD_RUN_CONTEXT_MISMATCH", entityType: "household_projection",
      message: "Run context must match the compiled horizon and currency." });
  }
  if (compiler.openingMode !== undefined && !historical || historical &&
      (run.simulationEnd > run.dataCutoff || run.dataCutoff > run.asOf || boundaries.some(item =>
        item.asOf === undefined || atMidnight(item.asOf) !== run.simulationStart))) {
    throw new ValidationError({ severity: "error", code: "B1_HISTORICAL_OPENING_INVALID", entityType: "household_projection",
      message: "B1 historical mode requires an authored opening at simulationStart and observation through the entire horizon." });
  }
  if (fixedIncome && boundaries.some(item => item.asOf === undefined || atMidnight(item.asOf) !== run.simulationStart))
    throw new ValidationError({ severity: "error", code: "FIXED_INCOME_AUTHORED_OPENING_REQUIRED", entityType: "household_projection",
      message: "Fixed-income original settlement requires explicitly authored canonical balances at the simulation opening." });
  if (retirementCash && boundaries.some(item => item.asOf === undefined || atMidnight(item.asOf) !== run.simulationStart))
    throw new ValidationError({ severity: "error", code: "RETIREMENT_AUTHORED_OPENING_REQUIRED", entityType: "household_projection",
      message: "Selected retirement or education cash requires independently reconciled canonical balances at simulation opening." });
  if (!historical && !fixedIncome && !retirementCash && boundaries.some(item => item.asOf !== undefined && atMidnight(item.asOf) !== run.asOf)) {
    throw new ValidationError({ severity: "error", code: "HOUSEHOLD_AS_OF_MISMATCH", entityType: "household_projection",
      message: "Household asOf must match every participating compiler boundary." });
  }
}

function forecastExecutable(compiled: CompiledHouseholdProjection, model: PortableModelEnvelope,
  compiler: HouseholdProjectionCompilerRequest, template: ForecastTemplate, runIdentity: string, resolved?: ResolvedScenario,
  selectedFsaRun?: SelectedFsaRunBinding): ExecutableHouseholdProjection {
  const selectedScenario = resolved?.scenario.scenarioId ?? scenarioId(compiled.scenarioIdentity);
  const sources = compiled.consumerDebtSources ?? [];
  if (compiler.openingMode === "b1-historical-opening/v1") {
    const bound = new Map(sources.filter(source => source.scenarioId === selectedScenario).map(source => [source.liabilityId, source]));
    const banks = new Set([...bound.values()].map(source => source.bankAccountId));
    if (bound.size === 0 || Object.keys(resolved?.effectiveChanges ?? {}).length > 0 ||
        Object.keys(compiled.reconciledOpeningState.accounts).some(id => !banks.has(id)) ||
        compiled.liabilityInput?.loans.some(loan => !bound.has(loan.principalLiabilityId) || loan.extraPrincipalPayments?.length))
      rejectConsumerDebtSource("B1 historical execution requires a matching selection of independently addressed debt and opening cash without scenario operations.");
  }
  const selected = resolved === undefined ? compiled : {
    ...compiled,
    cashFlowInput: compiled.cashFlowInput === undefined ? undefined : !scenarioChangesDomain(resolved, scenarioKinds.cash)
      ? compiled.cashFlowInput : applyVerticalSlice2Scenario(compiled.cashFlowInput, filteredScenario(resolved, scenarioKinds.cash), template),
    investmentInput: compiled.investmentInput === undefined ? undefined : !scenarioChangesDomain(resolved, scenarioKinds.investments)
      ? compiled.investmentInput : applyVerticalSlice3Scenario(compiled.investmentInput, filteredScenario(resolved, scenarioKinds.investments), template),
    liabilityInput: compiled.liabilityInput === undefined ? undefined : !scenarioChangesDomain(resolved, scenarioKinds.liabilities)
      ? compiled.liabilityInput : applyVerticalSlice4Scenario(compiled.liabilityInput, filteredScenario(resolved, scenarioKinds.liabilities), template),
    scenarioIdentity: String(resolved.scenario.scenarioId),
  };
  const run = { asOf: template.asOf, dataCutoff: template.dataCutoff, simulationStart: template.simulationStart,
    simulationEnd: template.simulationEnd, runId: runId(runIdentity), scenarioId: selectedScenario };
  const revolving = sources.filter(row => row.family === "heloc" || row.family === "credit_card");
  const selectedRevolving = revolving.filter(row => row.scenarioId === run.scenarioId);
  if (selectedRevolving.length !== new Set(revolving.map(row => row.liabilityId)).size)
    rejectConsumerDebtSource("Selected scenario lacks matching revolving debt original references");
  const helocs = selectedRevolving.filter(row => row.family === "heloc");
  const cards = selectedRevolving.filter(row => row.family === "credit_card");
  const withDebt = { ...selected,
    ...(selected.liabilityInput === undefined || sources.length === 0 ? {} : {
      liabilityInput: bindConsumerFixedLoans(selected.liabilityInput, sources, run),
    }),
    ...(selectedRevolving.length === 0 ? {} : { participants: [...(selected.participants ?? []),
      ...(helocs.length === 0 ? [] : [createConsumerHelocDrawParticipant({ bindings: helocs, run })]),
      ...(cards.length === 0 ? [] : [createConsumerCardOriginalParticipant({ bindings: cards, run })]),
    ] }),
  };
  let executable = compiler.fsaCashSource === undefined ? withDebt
    : bindFsaCashForRun(model, compiler.fsaCashSource, withDebt, createRunContext({ ...template, runId: run.runId, scenarioId: run.scenarioId }), selectedFsaRun);
  if (compiler.retirementCashSource !== undefined) {
    const { participant, creditPositions } = createHouseholdRetirementCashParticipant(model, executable.reconciledOpeningState, compiler.retirementCashSource,
      createRunContext({ ...template, runId: run.runId, scenarioId: run.scenarioId }));
    executable = { ...executable, participants: [...(executable.participants ?? []), participant],
      nonInvestmentPositionIds: [...new Set([...(executable.nonInvestmentPositionIds ?? []), ...creditPositions])].sort() };
  }
  if (compiler.educationCashSource !== undefined) {
    const participant = createHouseholdEducationCashParticipant(model, executable.reconciledOpeningState, compiler.educationCashSource,
      createRunContext({ ...template, runId: run.runId, scenarioId: run.scenarioId }));
    executable = { ...executable, participants: [...(executable.participants ?? []), participant] };
  }
  if (compiler.educationRothSource !== undefined) {
    const participant = createHouseholdEducationRothParticipant(model, executable.reconciledOpeningState, compiler.educationRothSource,
      createRunContext({ ...template, runId: run.runId, scenarioId: run.scenarioId }));
    executable = { ...executable, participants: [...(executable.participants ?? []), participant] };
  }
  if (compiler.workplaceCashSource !== undefined) {
    const incomeIds = new Set<string>(executable.cashFlowInput?.incomes.map(stream => stream.id));
    const { participant, creditPositions } = createHouseholdWorkplaceCashParticipant(model, executable.reconciledOpeningState, compiler.workplaceCashSource,
      createRunContext({ ...template, runId: run.runId, scenarioId: run.scenarioId }), incomeIds);
    executable = { ...executable, participants: [...(executable.participants ?? []), participant],
      nonInvestmentPositionIds: [...new Set([...(executable.nonInvestmentPositionIds ?? []), ...creditPositions])].sort() };
  }
  for (const selection of [compiler.iraContributionSource, compiler.iraConversionSource]) {
    if (selection === undefined) continue;
    const participant = createHouseholdIraConversionParticipant(model, executable.reconciledOpeningState, selection,
      createRunContext({ ...template, runId: run.runId, scenarioId: run.scenarioId }));
    executable = { ...executable, participants: [...(executable.participants ?? []), participant] };
  }
  if (compiler.iraCloseoutSource !== undefined) {
    const participant = createHouseholdIraCloseoutParticipant(model, compiler.iraCloseoutSource,
      createRunContext({ ...template, runId: run.runId, scenarioId: run.scenarioId }));
    executable = { ...executable, participants: [...(executable.participants ?? []), participant] };
  }
  if (compiler.fixedIncomeSources?.length) {
    const selections = compiler.fixedIncomeSources;
    const state = cloneAuthoritativeState(executable.reconciledOpeningState);
    const first = new Map<string, typeof selections[number]>();
    for (const selection of selections) {
      const address = selection.family === "tips" ? selection.binding.event : selection.binding;
      const prior = first.get(selection.binding.identity.holdingId);
      const priorAddress = prior === undefined ? undefined : prior.family === "tips" ? prior.binding.event : prior.binding;
      if (!priorAddress || address.effectiveAt < priorAddress.effectiveAt) first.set(selection.binding.identity.holdingId, selection);
      if (atMidnight(address.effectiveAt) < run.simulationStart || atMidnight(address.effectiveAt) >= run.simulationEnd)
        throw new ValidationError({ severity: "error", code: "FIXED_INCOME_EVENT_OUTSIDE_RUN", entityType: "household_projection", message: "Selected fixed-income event is outside the forecast horizon." });
    }
    for (const [id, selection] of first) {
      const position = state.positions[id];
      const identity = selection.binding.identity;
      const holding = objects(model, "Investment").find(row => row.investment_id === id);
      const qualified = qualifyFixedIncomeEvent(selection, run);
      if (qualified.status === "incomplete") continue;
      const event = qualified.event;
      const lots = holding?.tax_lots;
      const lot = Array.isArray(lots) && lots.length === 1 ? lots[0] : undefined;
      const modelLot = lot !== null && typeof lot === "object" && !Array.isArray(lot) ? lot : undefined;
      if (!position || atMidnight(event.openingAt) !== run.simulationStart || state.accounts[identity.wrapperId]?.ownerId !== identity.personId ||
          !modelLot || modelLot.id !== identity.lotId || modelLot.acquired !== event.purchaseDate ||
          (holding?.acquisition_date != null && holding.acquisition_date !== event.purchaseDate) ||
          (holding?.cost_basis != null && (event.openingBasis === null || typeof holding.cost_basis !== "string" || !money(holding.cost_basis).equals(event.openingBasis))) ||
          typeof modelLot.quantity !== "string" || !decimal(modelLot.quantity).equals(decimal("1")) ||
          event.openingBasis !== null && (typeof modelLot.basis !== "string" || !money(modelLot.basis).equals(event.openingBasis)))
        throw new ValidationError({ severity: "error", code: "FIXED_INCOME_OPENING_LOT_MISMATCH", entityType: "Investment",
          entityId: id, message: "An independently qualified issuer opening must match the owned canonical lot and exact model basis." });
      state.positions[id] = { ...position, fixedIncome: { family: event.family, householdId: identity.householdId,
        instrumentId: event.instrumentId, lotId: identity.lotId, basisId: identity.basisId, at: event.openingAt, basis: event.openingBasis,
        ...(event.securityId === undefined ? {} : { securityId: event.securityId }),
        ...(event.family === "series_ee" ? { previouslyRecognizedFederalInterest: event.previouslyRecognizedFederalInterest ?? null,
          ...(event.election === undefined ? {} : { election: event.election }) } : {}) } };
      try { assertFixedIncomeEventPosition(event, state); }
      catch (error) {
        throw new ValidationError({ severity: "error", code: "FIXED_INCOME_OPENING_POSITION_MISMATCH", entityType: "Investment",
          entityId: id, message: error instanceof Error ? error.message : "Canonical fixed-income opening admission failed." });
      }
    }
    executable = { ...executable, reconciledOpeningState: state, participants: [...(executable.participants ?? []),
      createHouseholdFixedIncomeParticipant({ run, events: selections })] };
  }
  if (compiler.benefitSources !== undefined) {
    const scope = resolveHouseholdScope(model);
    if (scope.status !== "compiled") throw new ValidationError({ severity: "error", code: "BENEFIT_MEMBER_MISMATCH", entityType: "household_projection", message: "Benefit sources need the canonical household roster." });
    const benefits = compiler.benefitSources;
    const pensionMembers = new Set((benefits.pension ?? []).flatMap(({ claim }) => [claim.identity.participantPersonId, claim.identity.beneficiaryId]));
    if ((executable.cashFlowInput?.incomes ?? []).some(stream => readModeledIncomeBinding(stream.modeledPayroll)?.nonSalaryType === "pension" &&
        (pensionMembers.has(stream.ownerId) || pensionMembers.size > 0 && stream.ownerId === scope.value.householdId)))
      throw new ValidationError({ severity: "error", code: "PENSION_EXCLUSIVE_REPRESENTATION_REQUIRED", entityType: "household_projection", message: "A modeled pension stream overlaps a selected independently sourced pension recipient." });
    if ((benefits.ssa ?? []).some(event => event.eventAt < run.simulationStart || event.eventAt >= run.simulationEnd) ||
        (benefits.ssaNonpayments ?? []).some(pin => `${pin.eventPeriod.start}T00:00:00.000Z` < run.simulationStart ||
          `${pin.eventPeriod.endExclusive}T00:00:00.000Z` > run.simulationEnd || pin.eventPeriod.start.slice(8) !== "01" ||
          utcMonthDifference(instant(`${pin.eventPeriod.start}T00:00:00.000Z`), instant(`${pin.eventPeriod.endExclusive}T00:00:00.000Z`)) !== 1))
      throw new ValidationError({ severity: "error", code: "BENEFIT_SCOPE_MISMATCH", entityType: "household_projection", message: "Selected SSA occurrences and covered months must belong to the actual run horizon." });
    const participants = [...(executable.participants ?? [])];
    if (benefits.pension?.length) participants.push(createHouseholdPensionParticipant({ canonicalTax: true, householdId: scope.value.householdId,
      claims: benefits.pension, run: { runId: run.runId, scenarioId: run.scenarioId, asOf: run.asOf, dataCutoff: run.dataCutoff,
        horizon: { start: civilDate(run.simulationStart.slice(0, 10)), endExclusive: civilDate(run.simulationEnd.slice(0, 10)) } } }));
    if (benefits.ssa?.length || benefits.ssaNonpayments?.length) participants.push(createSsaMedicareParticipant({ requiresModelSource: true, householdId: scope.value.householdId,
      personId: scope.value.memberIds[0]!, memberIds: scope.value.memberIds, payments: [], nativePayments: benefits.ssa ?? [], nonpaymentPins: benefits.ssaNonpayments ?? [],
      exclusiveWages: executable.cashFlowInput?.incomes ?? [] }));
    if (benefits.mixedMedicare !== undefined) {
      const opening = executable.reconciledOpeningState;
      const payables = { ...opening.liabilities };
      const authoredLiabilities = new Set(objects(model, "Liability").map(row => String(row.liability_id).toLowerCase()));
      const payableOwners = new Map<string, string>();
      let added = false;
      for (const descriptor of benefits.mixedMedicare.descriptors) {
        const month = qualifyMedicareRouteMonthDescriptor(descriptor);
        for (const due of month.expected) {
          if ("record" in due || due.kind !== "bank") continue;
          const id = due.payableId;
          const owner = due.expense.witness.beneficiary;
          if (opening.liabilities[id] !== undefined || authoredLiabilities.has(id) ||
              (payableOwners.has(id) && payableOwners.get(id) !== owner))
            throw new ValidationError({ severity: "error", code: "MEDICARE_PAYABLE_OVERLAP",
              entityType: "household_projection", message: "A selected Medicare payable overlaps another member or an authored liability." });
          if (payables[id] === undefined) {
            // Internal clearing balance. Only the selected due writer can
            // create a liability, recognize the premium or settle BANK cash.
            payables[id] = { id, balance: Money.zero(template.baseCurrency) };
            payableOwners.set(id, owner);
            added = true;
          }
        }
      }
      if (added) executable = { ...executable, reconciledOpeningState: createAuthoritativeState({ ...opening, liabilities: payables }) };
      participants.push(createMixedMedicareRouteParticipant({ ...benefits.mixedMedicare, requiresModelSource: true, canonicalMemberIds: scope.value.memberIds }));
    }
    const creditPositions = observeHouseholdPensionSources(participants, createRunContext({ ...template, runId: run.runId, scenarioId: run.scenarioId }));
    const ssaCredits = [...(benefits.ssa ?? []).map(event => event.eventAt), ...(benefits.mixedMedicare?.descriptors ?? []).flatMap(month => month.ssa.map(event => event.eventAt))]
      .map(at => taxBalanceIds("US:FEDERAL", at.slice(0, 4)).creditPositionId);
    executable = { ...executable, participants, nonInvestmentPositionIds: [...new Set([...(executable.nonInvestmentPositionIds ?? []), ...creditPositions, ...ssaCredits])].sort() };
  }
  if (!executable.cashFlowInput?.incomes.some(stream => stream.modeledPayroll !== undefined)) return executable;
  const sourceFingerprint = modeledPayrollKey({ model, compiler, resolved, runIdentity, template: {
    asOf: template.asOf, dataCutoff: template.dataCutoff, simulationStart: template.simulationStart,
    simulationEnd: template.simulationEnd, baseCurrency: template.baseCurrency,
  } });
  const resolvePolicy = modeledPlanPolicies(model, executable.cashFlowInput, executable.scenarioIdentity);
  return { ...executable, cashFlowInput: { ...executable.cashFlowInput, incomes: executable.cashFlowInput.incomes.map(income => {
    const binding = readModeledIncomeBinding(income.modeledPayroll);
    if (binding === undefined) return income;
    const stream = income.payrollContributions?.length ? { ...income, payrollContributions: income.payrollContributions.map(allocation =>
      ({ ...allocation, policy: resolvePolicy(allocation.policy) })) } : income;
    const bank = executable.reconciledOpeningState.accounts[stream.depositAccountId]!;
    return issueForecastSalary({ ...binding, stream: withoutModeledPayroll(stream), householdId: executable.cashFlowInput!.householdId,
      events: executable.cashFlowInput!.events.filter(event => event.targetId === stream.id),
      bank: { id: bank.id, kind: bank.kind, ownerId: bank.ownerId }, start: template.simulationStart, end: template.simulationEnd,
      asOf: template.asOf, scenarioId: executable.scenarioIdentity, sourceFingerprint, runId: runIdentity, dataCutoff: template.dataCutoff });
  }) } };
}
interface ForecastPayrollPayload {
  readonly modelFingerprint: string;
  readonly request: HouseholdForecastRequest;
  readonly resolved?: ResolvedScenario;
  readonly contextFingerprint: string;
  readonly manifest: readonly { readonly incomeId: string; readonly personId: string; readonly bankId: string;
    readonly economics: string; readonly start: string; readonly end?: string; readonly reference: ModeledPayrollReference }[];
}
const payrollManifest = (executable: ExecutableHouseholdProjection): ForecastPayrollPayload["manifest"] =>
  (executable.cashFlowInput?.incomes ?? []).filter(stream => stream.modeledPayroll !== undefined).map(stream => ({
    incomeId: stream.id, personId: stream.ownerId, bankId: stream.depositAccountId, reference: stream.modeledPayroll!,
    economics: modeledPayrollKey(withoutModeledPayroll(stream)), start: stream.start, ...(stream.end === undefined ? {} : { end: stream.end }),
  })).sort((a, b) => a.incomeId.localeCompare(b.incomeId));
const replayModelSignature = (value: ExecutableHouseholdProjection) => modeledPayrollKey({
  cash: value.cashFlowInput, opening: value.reconciledOpeningState, scenario: value.scenarioIdentity, months: value.executionMonths,
  investments: value.investmentInput, liabilities: value.liabilityInput, primitiveState: value.reconciledPrimitiveState,
  scenarioBindings: value.scenarioBindings, standaloneAssets: value.standaloneAssets,
  contentionPolicy: value.contentionPolicy, nonInvestmentPositionIds: value.nonInvestmentPositionIds,
  participants: value.participants?.map(({ id, version, economicInputs, portableCodec }) => ({ id, version, economicInputs, portableCodec })),
});
// Only reconstructed signatures are cached, never a second model or per-month
// histories. Every read recomputes the independent model fingerprint first.
const requalifiedModels = new Map<string, string>();
const requalifiedHealthParticipants = new WeakSet<object>();
registerModeledPayrollReplayAuthority("application-household/v1", (basis, executable, context, independentSource, taxReference) => {
  const model = independentSource as PortableModelEnvelope;
  const payload = basis.payload as ForecastPayrollPayload;
  const mismatch = (): never => { throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: modeled salary source differs"); };
  if (!model?.objects || !payload || !payload.request?.compiler ||
    payload.modelFingerprint !== modeledPayrollKey(model) || payload.contextFingerprint !== modeledPayrollKey(context) ||
    !Array.isArray(payload.manifest) || (payload.manifest.length === 0 && !hasBoundConsumerDebt(executable) && payload.request.compiler.originalSourceSet === undefined && payload.request.compiler.fsaCashSource === undefined && payload.request.compiler.benefitSources === undefined && !payload.request.compiler.fixedIncomeSources?.length && !hasSelectedLifecycleSource(payload.request.compiler)) || payload.manifest.length > 1200 ||
    canonicalSerialize(payload.manifest) !== canonicalSerialize(payrollManifest(executable)) ||
    new Set(payload.manifest.map(row => row.incomeId)).size !== payload.manifest.length ||
    context.runId !== payload.request.runIdentity || context.asOf !== `${payload.request.asOf}T00:00:00.000Z` ||
    context.dataCutoff !== `${payload.request.dataCutoff}T00:00:00.000Z`) mismatch();
  const compiler = resolveHouseholdOriginalSources(model, payload.request.compiler, context, sourceScenarioFingerprint(payload.resolved));
  validateForecastBoundary(compiler, context);
  const key = modeledPayrollKey({ payload, context });
  // A warm, still-owned kernel retains its exact compiler-issued object tokens.
  // Only cold transports require a fresh independent model reconstruction.
  const alreadyIssued = (executable.cashFlowInput?.incomes ?? []).every(stream =>
    stream.modeledPayroll === undefined || issuedForecastSalaries.has(stream.modeledPayroll));
  const healthParticipants = executable.participants?.filter(ownsRunBoundFsaCash) ?? [];
  const healthIssued = compiler.fsaCashSource === undefined ||
    healthParticipants.length > 0 && healthParticipants.every(participant => requalifiedHealthParticipants.has(participant));
  if (payload.request.compiler.originalSourceSet === undefined && taxReference === undefined && alreadyIssued && healthIssued &&
      requalifiedModels.get(key) === replayModelSignature(executable)) {
    observeFsaCashRunSources(executable.participants, context);
    observeHouseholdPensionSources(executable.participants, context);
    return executable;
  }
  if (payload.resolved !== undefined && canonicalSerialize(resolveScenario(payload.resolved.layers, payload.resolved.scenario.scenarioId)) !== canonicalSerialize(payload.resolved)) mismatch();
  if (selectedHealthOpeningFailure(model, compiler) !== undefined) return mismatch();
  const selectedFsaRun = qualifySelectedFsaRun(model, compiler.fsaCashSource, context);
  const compiled = compileHouseholdProjection(model, compiler, undefined, selectedFsaRun);
  if (compiled.status !== "compiled") return mismatch();
  const current = forecastExecutable(compiled.value, model, compiler, context, payload.request.runIdentity, payload.resolved, selectedFsaRun);
  if (taxReference !== undefined) {
    const { index, id, version, codec, inputFingerprint } = taxReference;
    const tax = current.participants?.[index];
    if (id !== "tax" || !Number.isSafeInteger(index) || index < 0 || tax?.id !== id || tax.version !== version ||
        tax.portableCodec !== codec || !["household-tax/v1", "household-tax/v2"].includes(codec) ||
        executable.participants?.some(participant => participant.id === id) ||
        createInputFingerprint({ runContext: context, openingState: tax.economicInputs }) !== inputFingerprint) mismatch();
    const participants = [...(executable.participants ?? [])];
    participants.splice(index, 0, tax!);
    executable = { ...executable, participants };
  }
  const signature = replayModelSignature(executable);
  // Recover the published participant contract from the archive while taking
  // all economic inputs from the independent model compiler.
  const legacy = new Map(executable.participants?.flatMap(participant =>
    participant.portableCodec === legacyConsumerCardOriginalCodec || participant.portableCodec === legacyConsumerHelocDrawCodec
      ? [[participant.id, participant.portableCodec] as const] : []) ?? []);
  const reconstructed = legacy.size === 0 ? current : { ...current, participants: (current.participants ?? []).map(participant => {
    const codec = legacy.get(participant.id);
    return codec === undefined ? participant : restoreHouseholdParticipant({ id: participant.id, version: "1", codec,
      economicInputs: participant.economicInputs });
  }) };
  if (reconstructed.scenarioIdentity !== context.scenarioId || canonicalSerialize(payrollManifest(reconstructed)) !== canonicalSerialize(payload.manifest) ||
    replayModelSignature(reconstructed) !== signature) mismatch();
  if (payload.request.compiler.originalSourceSet !== undefined)
    replaySourceSetAdmissions.set(context, sourceSetObserver(model, payload.request.compiler, compiler, context, payload.resolved));
  if (requalifiedModels.size >= 16) requalifiedModels.delete(requalifiedModels.keys().next().value!);
  requalifiedModels.set(key, signature);
  for (const participant of [...healthParticipants, ...(reconstructed.participants?.filter(ownsRunBoundFsaCash) ?? [])])
    requalifiedHealthParticipants.add(participant);
  if (payload.manifest.length === 0) {
    return reconstructed;
  }
  const canonical = new Map((reconstructed.cashFlowInput?.incomes ?? []).filter(stream => stream.modeledPayroll !== undefined)
    .map(stream => [stream.id, stream.modeledPayroll!] as const));
  // The portable address is never independent authority. Only a token freshly
  // issued by recompiling the separately supplied model can enter the restored
  // immutable kernel. This shallow replacement does not duplicate economic data.
  const restored = { ...executable, cashFlowInput: {
    ...executable.cashFlowInput!, incomes: executable.cashFlowInput!.incomes.map(stream => {
      if (stream.modeledPayroll === undefined) return stream;
      const reference = canonical.get(stream.id);
      if (reference === undefined) return mismatch();
      if (canonicalSerialize(reference) !== canonicalSerialize(stream.modeledPayroll)) return mismatch();
      return { ...stream, modeledPayroll: reference };
    }),
  } };
  return restored;
});

/** Application-owned restore entry: the model is supplied independently of the
 * portable proposal. Legacy artifacts do not require it. */
export const restoreHouseholdForecastEvidence = (artifact: unknown, model?: PortableModelEnvelope,
  observer?: import("../simulation/r3/replayArtifact.js").ReplayRestoreObserver) => {
  const restored = restorePortableHouseholdReplayArtifact(artifact, observer, model);
  if (model && objects(model, "Insurance").some(row => row.insurance_type === "health") &&
      !restored.replay.kernel.executable.participants?.some(participant => selectedHealthPremiumInventory(participant) !== undefined))
    throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: canonical health policy selection is absent");
  return restored;
};
export interface HouseholdMoneyReadModel {
  readonly amount: string;
  readonly currency: string;
}
export interface HouseholdDebtBalance {
  readonly loanId: string;
  readonly principal: HouseholdMoneyReadModel;
  readonly outstandingInterest: HouseholdMoneyReadModel;
}
export type HouseholdLiquidityShortfallReadModel = { readonly mortgageFunding?: import("./compiler/mortgageFundingPresentation.js").MortgageFundingContext } & (
  | {
      readonly kind: "proposal";
      readonly origin?:
        | "cash_flow"
        | "required_debt_service"
        | "extra_principal";
      readonly proposalId: string;
      readonly claimId: string;
      readonly fundingPolicyId: string;
      readonly requestedAmount: HouseholdMoneyReadModel;
      readonly fundedAmount: HouseholdMoneyReadModel;
      readonly shortfallAmount: HouseholdMoneyReadModel;
      readonly evaluatedAt: string;
    }
  | {
      readonly kind: "all_or_nothing_group";
      readonly origin?: "required_debt_service" | "extra_principal";
      readonly constraintId: string;
      readonly proposalIds: readonly string[];
      readonly claimIds: readonly string[];
      readonly fundingPolicyId: string;
      readonly requestedAmount: HouseholdMoneyReadModel;
      readonly fundedAmount: HouseholdMoneyReadModel;
      readonly shortfallAmount: HouseholdMoneyReadModel;
      readonly evaluatedAt: string;
    });
export interface HouseholdForecastPoint {
  readonly retirementPayments?: readonly { readonly transactionId: string; readonly personId: string;
    readonly sourceAccountId: string; readonly destinationAccountId: string; readonly gross: HouseholdMoneyReadModel;
    readonly deposited: HouseholdMoneyReadModel; readonly withheld: HouseholdMoneyReadModel }[];
  readonly benefitIncome?: readonly { readonly transactionId: string; readonly family: "ssa" | "pension"; readonly personId: string;
    readonly gross: HouseholdMoneyReadModel; readonly deposited: HouseholdMoneyReadModel; readonly withheld: HouseholdMoneyReadModel;
    readonly medicareDeduction: HouseholdMoneyReadModel }[];
  readonly outputCapabilities?: HouseholdOutputCapabilities;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly cash: HouseholdMoneyReadModel;
  readonly investmentValue: HouseholdMoneyReadModel;
  readonly assets: HouseholdMoneyReadModel;
  readonly totalAssets: HouseholdMoneyReadModel;
  readonly liabilities: HouseholdMoneyReadModel;
  readonly totalLiabilities: HouseholdMoneyReadModel;
  readonly netWorth: HouseholdMoneyReadModel;
  readonly debtPrincipalReduction: HouseholdMoneyReadModel;
  readonly statementIncome: HouseholdMoneyReadModel;
  readonly statementExpenses: HouseholdMoneyReadModel;
  readonly gains: HouseholdMoneyReadModel;
  readonly operatingCashFlow: HouseholdMoneyReadModel;
  readonly investingCashFlow: HouseholdMoneyReadModel;
  readonly financingCashFlow: HouseholdMoneyReadModel;
  readonly investmentContributionPrincipal: HouseholdMoneyReadModel;
  readonly fees: HouseholdMoneyReadModel;
  readonly unrealizedGain: HouseholdMoneyReadModel;
  readonly debtBalances: readonly HouseholdDebtBalance[];
  readonly revolvingDebtBalances?: readonly { readonly liabilityId: string; readonly family: string;
    readonly balance: HouseholdMoneyReadModel; readonly chargeBalance?: HouseholdMoneyReadModel }[];
  readonly issuerCardMinimums?: readonly ReturnType<typeof issuerCardMinimumDto>[];
  readonly liquidityShortfalls: readonly HouseholdLiquidityShortfallReadModel[];
  readonly traceIds: readonly string[];
  readonly traceRefs: readonly CalculationTraceRef[];
}
export interface HouseholdOpeningSnapshot {
  readonly authoredOpening?: { readonly version: "b1-historical-opening/v1"; readonly effectiveAt: string };
  readonly outputCapabilities?: HouseholdOutputCapabilities;
  readonly cash: HouseholdMoneyReadModel;
  readonly investmentValue: HouseholdMoneyReadModel;
  readonly standaloneAssetValue: HouseholdMoneyReadModel;
  readonly totalAssets: HouseholdMoneyReadModel;
  readonly totalLiabilities: HouseholdMoneyReadModel;
  readonly netWorth: HouseholdMoneyReadModel;
  readonly accounts: readonly {
    readonly accountId: string;
    readonly cash: HouseholdMoneyReadModel;
  }[];
  readonly positions: readonly {
    readonly positionId: string;
    readonly accountId: string;
    readonly value: HouseholdMoneyReadModel;
  }[];
  readonly debts: readonly {
    readonly liabilityId: string;
    readonly balance: HouseholdMoneyReadModel;
  }[];
}
export interface HouseholdForecastBoundaries {
  readonly requestedHorizon: { readonly start: string; readonly end: string };
  readonly reachedThrough?: string;
  readonly stoppedAt?: string;
  readonly asOf: string;
  readonly dataCutoff: string;
  readonly simulationStart: string;
  readonly simulationEnd: string;
  readonly actualForecastBoundary: string;
}
export type PersonalHouseholdForecastReadModel =
  | {
      readonly scope: "household";
      readonly status: "unavailable";
      readonly executionError?: true;
      readonly message: string;
      readonly diagnostics: readonly (ValidationIssue | CapabilityDiagnostic)[];
    }
  | ({
      readonly scope: "household";
      readonly status: "completed" | "incomplete";
      readonly requiresConsumerDebtObservation?: true;
      readonly requiresHealthSourceObservation?: true;
      readonly requiresBenefitSourceObservation?: true;
      readonly requiresFixedIncomeSourceObservation?: true;
      readonly requiresRetirementCashSourceObservation?: true;
      readonly projectedLaw?: CompiledHouseholdProjection["projectedLaw"];
      readonly diagnosticCatalogs?: ForecastCatalogTable;
      readonly points: readonly HouseholdForecastPoint[];
      readonly contributionCapacities: ReturnType<typeof contributionCapacityReadModel>;
      readonly contingentPositions: readonly { readonly positionId: string; readonly accountId: string; readonly value: HouseholdMoneyReadModel }[];
      readonly openingSnapshot: HouseholdOpeningSnapshot;
      readonly actualHistoryAvailable: false;
      readonly retirementMilestones: readonly {
        readonly eventId: string;
        readonly incomeId: string;
        readonly date: string;
        readonly label: string;
      }[];
      readonly liquidityShortfalls: readonly HouseholdLiquidityShortfallReadModel[];
      readonly debtPayoffs: readonly {
        readonly loanId: string;
        readonly scheduledAt: string;
      }[];
      readonly diagnostics: readonly HouseholdDiagnostic[];
    } & HouseholdForecastBoundaries);

const moneyDto = (value: Money): HouseholdMoneyReadModel =>
  Object.freeze({
    amount: value.amount.toString(),
    currency: value.currency.code,
  });

export function householdBenefitRows(result: Pick<HouseholdForecastSummaryResult, "replay"> & Partial<Pick<HouseholdForecastSummaryResult, "state">>) {
  const rowsByMonth = new Map<string, NonNullable<HouseholdForecastPoint["benefitIncome"]>[number][]>();
  if (!hasBoundRetirementBenefits(result.replay.kernel.executable)) return rowsByMonth;
  const terminal = householdReplayTerminalRoot(result), currency = result.replay.runContext.baseCurrency;
  for (const { registration, transaction } of Object.values(terminal.d2PostedTransactions ?? {})) {
    const pension = registration.kind === "household_domain" ? registration.evidence.pension : undefined;
    const ssa = registration.kind === "ssa_medicare_payment" ? terminal.ssaMedicarePayments?.[registration.paymentKey] : undefined;
    if (pension === undefined && ssa === undefined) continue;
    const amount = (type: "income" | "cash" | "expense", posting: "debit" | "credit") => transaction.legs.filter(leg =>
      leg.type === type && leg.posting === posting).reduce((sum, leg) => sum.plus(leg.amount), Money.zero(currency));
    const withheld = ssa?.payable.taxWithholding.amount ?? pension?.withholding.reduce((sum, row) => sum.plus(row.amount), Money.zero(currency)) ?? Money.zero(currency);
    const gross = amount("income", "credit"), deposited = amount("cash", "debit"), medicare = ssa === undefined ? Money.zero(currency) : amount("expense", "debit");
    if (!gross.equals(deposited.plus(withheld).plus(medicare))) throw new Error("Benefit journal cannot be reconciled to deposit and withholding");
    const month = transaction.date.slice(0, 7), rows = rowsByMonth.get(month) ?? [];
    rows.push({ transactionId: transaction.id, family: ssa === undefined ? "pension" : "ssa", personId: registration.personId,
      gross: moneyDto(gross), deposited: moneyDto(deposited), withheld: moneyDto(withheld), medicareDeduction: moneyDto(medicare) });
    rowsByMonth.set(month, rows);
  }
  for (const rows of rowsByMonth.values()) rows.sort((a, b) => a.transactionId.localeCompare(b.transactionId));
  return rowsByMonth;
}

export function householdWithdrawalRows(result: Pick<HouseholdForecastSummaryResult, "replay"> & Partial<Pick<HouseholdForecastSummaryResult, "state">>) {
  const withdrawals = new Map<string, NonNullable<HouseholdForecastPoint["retirementPayments"]>[number][]>();
  if (hasBoundRetirementCash(result.replay.kernel.executable)) {
    for (const { registration, transaction } of Object.values(householdReplayTerminalRoot(result).d2PostedTransactions ?? {})) {
      if (registration.kind !== "retirement_cash_distribution") continue;
      const payment = registration.distribution;
      if (payment.transactionId !== transaction.id || !payment.gross.equals(payment.netBank.plus(payment.withholding)))
        throw new Error("Distribution does not reconcile to the admitted deposit and withholding.");
      const month = transaction.date.slice(0, 7), rows = withdrawals.get(month) ?? [];
      rows.push({ transactionId: transaction.id, personId: payment.personId, sourceAccountId: payment.sourceAccountId,
        destinationAccountId: payment.destinationAccountId, gross: moneyDto(payment.gross),
        deposited: moneyDto(payment.netBank), withheld: moneyDto(payment.withholding) });
      withdrawals.set(month, rows);
    }
  }
  for (const rows of withdrawals.values()) rows.sort((a, b) => a.transactionId.localeCompare(b.transactionId));
  return withdrawals;
}

export function issuerCardMinimumDto({ required, credited, unpaid, ...evidence }: import("../simulation/r3/domainOperations.js").IssuerCardMinimumEvidence) {
  return Object.freeze({ ...evidence, required: moneyDto(required), credited: moneyDto(credited), unpaid: moneyDto(unpaid) });
}

export interface HouseholdExplanationReadModel {
  readonly traceRefs: readonly CalculationTraceRef[];
  readonly sources: readonly {
    readonly traceId: string;
    readonly objectType: string;
    readonly objectId: string;
    readonly label: string;
  }[];
  readonly assumptions: readonly {
    readonly assumptionId: string;
    readonly label: string;
    readonly category?: string;
    readonly value?: string;
    readonly unit?: string;
  }[];
  readonly events: readonly {
    readonly eventId: string;
    readonly label: string;
    readonly eventType?: string;
    readonly date?: string;
  }[];
  readonly rules: readonly {
    readonly ruleId: string;
    readonly label: string;
  }[];
  readonly unresolvedTraceIds: readonly string[];
}

const canonicalObject = (
  model: PortableModelEnvelope,
  collection: string,
  idField: string,
  id: string,
): Record<string, unknown> | undefined =>
  (model.objects[collection] ?? []).find(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      String((value as Record<string, unknown>)[idField]).toLowerCase() ===
        id.toLowerCase(),
  ) as Record<string, unknown> | undefined;
const friendlyLabel = (
  value: Record<string, unknown> | undefined,
  fallback: string,
): string => {
  if (value === undefined) return fallback;
  for (const field of ["name", "source", "category", "symbol"])
    if (typeof value[field] === "string" && value[field] !== "")
      return String(value[field]);
  const person = [value.first_name, value.last_name]
    .filter((part) => typeof part === "string" && part !== "")
    .join(" ");
  return person || fallback;
};

/** Resolves only metadata explicitly carried by the result; it does not claim causality. */
export const resolveHouseholdExplanation = (
  model: PortableModelEnvelope,
  refs: readonly CalculationTraceRef[],
): HouseholdExplanationReadModel => {
  const assumptions = new Map<
    string,
    HouseholdExplanationReadModel["assumptions"][number]
  >();
  const events = new Map<
    string,
    HouseholdExplanationReadModel["events"][number]
  >();
  const rules = new Map<
    string,
    HouseholdExplanationReadModel["rules"][number]
  >();
  const sources = new Map<
    string,
    HouseholdExplanationReadModel["sources"][number]
  >();
  const unresolved = new Set<string>();
  // In-process anchors can resolve through a private replay closure. Validate
  // their independent model binding before that shortcut as well.
  for (const ref of refs) if (ref.replayArtifact !== undefined) {
    const address = ref.replayArtifact as { readonly basis: unknown };
    restoreHouseholdForecastEvidence(address.basis, model);
  }
  const resolvedRefs = resolveReplayTraceAnchors(refs, ref => {
    const address = ref.replayArtifact as { readonly basis: unknown; readonly start: string; readonly end: string };
    const basis = restorePortableHouseholdReplayArtifact(address.basis, undefined, model);
    const replay = replayHouseholdForecastWindow(basis, { start: instant(address.start), end: instant(address.end) });
    const identity = `household:replay:${basis.runMetadata.inputFingerprint}:${address.start}:${address.end}`;
    if (identity !== ref.traceId) throw new Error("HOUSEHOLD_REPLAY_BASIS_MISMATCH: explanation address differs from its artifacts");
    return replay.periods.flatMap(period => period.traceRefs);
  });
  for (const ref of resolvedRefs) {
    for (const id of ref.assumptionIds ?? []) {
      const value = canonicalObject(
        model,
        "Assumption",
        "assumption_id",
        String(id),
      );
      assumptions.set(
        String(id),
        Object.freeze({
          assumptionId: String(id),
          label: friendlyLabel(value, String(id)),
          ...(typeof value?.category === "string"
            ? { category: value.category }
            : {}),
          ...(typeof value?.value === "string" ? { value: value.value } : {}),
          ...(typeof value?.unit === "string" ? { unit: value.unit } : {}),
        }),
      );
    }
    for (const id of ref.eventIds ?? []) {
      const value = canonicalObject(model, "Event", "event_id", String(id));
      events.set(
        String(id),
        Object.freeze({
          eventId: String(id),
          label: friendlyLabel(value, String(id)),
          ...(typeof value?.event_type === "string"
            ? { eventType: value.event_type }
            : {}),
          ...(typeof value?.start_date === "string"
            ? { date: value.start_date }
            : {}),
        }),
      );
    }
    for (const id of ref.ruleIds ?? []) {
      const value = canonicalObject(
        model,
        "TaxRule",
        "tax_rule_id",
        String(id),
      );
      rules.set(
        String(id),
        Object.freeze({
          ruleId: String(id),
          label: friendlyLabel(value, String(id)),
        }),
      );
    }
    const match =
      /^compiler:canonical:(Household|Person|Account|Income|Expense|Asset|Liability|Investment|Assumption|Scenario|Event):([0-9a-f-]{36})(?::.*)?$/i.exec(
        String(ref.traceId),
      );
    if (match !== null) {
      const [, type, id] = match;
      const field = `${type!.toLowerCase()}_id`;
      const value = canonicalObject(model, type!, field, id!);
      if (value !== undefined)
        sources.set(
          String(ref.traceId),
          Object.freeze({
            traceId: String(ref.traceId),
            objectType: type!,
            objectId: id!,
            label: friendlyLabel(value, id!),
          }),
        );
      else unresolved.add(String(ref.traceId));
    } else unresolved.add(String(ref.traceId));
  }
  const ordered = <T extends { readonly [key: string]: unknown }>(
    values: Iterable<T>,
    field: keyof T,
  ) =>
    Object.freeze(
      [...values].sort((a, b) =>
        String(a[field]).localeCompare(String(b[field])),
      ),
    );
  return Object.freeze({
    traceRefs: Object.freeze([...resolvedRefs]),
    sources: ordered(sources.values(), "traceId"),
    assumptions: ordered(assumptions.values(), "assumptionId"),
    events: ordered(events.values(), "eventId"),
    rules: ordered(rules.values(), "ruleId"),
    unresolvedTraceIds: Object.freeze([...unresolved].sort()),
  });
};
const boundary = (request: HouseholdProjectionCompilerRequest) =>
  request.investments ?? request.liabilities ?? request.cashFlow;

export function compileHouseholdKernelForRun(
  model: PortableModelEnvelope,
  request: HouseholdProjectionCompilerRequest,
  runContext: RunContext,
): CompileResult<{ readonly executable: ExecutableHouseholdProjection; readonly kernel: ReturnType<typeof compileHouseholdKernel> }> {
  try {
    const context = createRunContext({ ...runContext, runId: runId(runContext.runId), scenarioId: scenarioId(runContext.scenarioId) });
    const compiler = resolveHouseholdOriginalSources(model, request, context);
    if (compiler.fsaCashSource !== undefined) {
      validateForecastBoundary(compiler, context);
      const openingFailure = selectedHealthOpeningFailure(model, compiler);
      if (openingFailure !== undefined) return openingFailure;
    }
    if (compiler.fsaCashSource !== undefined && compiler.fsaCashSource.version !== "fsa-cash-run-reference/v1") {
      const selection = boundary(compiler);
      const root = selectScenario(model, { capabilityName: "household_projection", executionLabel: "Household",
        ...(selection?.scenarioId === undefined ? {} : { scenarioId: selection.scenarioId }),
        ...(selection === undefined ? {} : { simulationStart: selection.simulationStart, simulationEnd: selection.simulationEnd }),
      });
      if (root.status !== "compiled") return root;
      if (root.value.id !== context.scenarioId) return { status: "invalid_model", diagnostics: [{
        severity: "error", code: "HOUSEHOLD_RUN_CONTEXT_MISMATCH", entityType: "household_projection",
        message: "Run context must match the compiled scenario.",
      }] };
    }
    const selectedFsaRun = qualifySelectedFsaRun(model, compiler.fsaCashSource, context);
    const result = compileHouseholdProjection(model, compiler, undefined, selectedFsaRun);
    if (result.status !== "compiled") return result;
    validateForecastBoundary(compiler, context);
    if (result.value.scenarioIdentity !== context.scenarioId) {
      throw new ValidationError({
        severity: "error", code: "HOUSEHOLD_RUN_CONTEXT_MISMATCH", entityType: "household_projection",
        message: "Run context must match the compiled scenario.",
      });
    }
    const executable = forecastExecutable(result.value, model, compiler, context, context.runId, undefined, selectedFsaRun);
    const kernel = result.value.executionKernel === undefined
      ? compileHouseholdKernel(executable, context.simulationStart)
      : applyHouseholdExecutionOverlay(result.value.executionKernel, executable);
    return { ...result, value: Object.freeze({ executable: kernel.executable, kernel }) };
  } catch (error) {
    if (error instanceof ValidationError) {
      if (error.issues.some(issue => issue.code === pensionFrontierUnavailable || issue.code === "HOUSEHOLD_SOURCE_PUBLISHER_UNAVAILABLE" ||
        issue.code === "HOUSEHOLD_SOURCE_SET_INCOMPLETE" || issue.code === "HOUSEHOLD_SOURCE_ROUTE_UNSUPPORTED" ||
        issue.code === "HOUSEHOLD_MEDICARE_SELECTION_INCOMPLETE" || issue.code === "RETIREMENT_SOURCE_UNAVAILABLE" ||
        issue.code === "RETIREMENT_AUTHORIZATION_INCOMPLETE" || issue.code === "RETIREMENT_SINGLE_ORIGINAL_UNSUPPORTED" ||
        issue.code === "RETIREMENT_HISTORY_PUBLISHER_UNAVAILABLE" || issue.code === "RETIREMENT_HISTORY_INCOMPLETE" ||
        issue.code === "RETIREMENT_HISTORY_SOURCE_CHANGED" || issue.code === "RETIREMENT_HISTORY_GUARD_UNSUPPORTED" ||
        issue.code === "RETIREMENT_FUNDED_RMD_ROUTE_UNSUPPORTED" || issue.code === "IRA_CLOSEOUT_ORIGINAL_INCOMPLETE" ||
        issue.code === "IRA_CLOSEOUT_ORIGINAL_CHANGED"))
        return { status: "unsupported", diagnostics: error.issues.map(issue => ({ ...issue, capability: "household_projection" })) };
      return { status: "invalid_model", diagnostics: error.issues };
    }
    throw error;
  }
}
const shortfallDto = (
  value:
    | LiquidityShortfall
    | (AllOrNothingLiquidityShortfall & {
        readonly origin?: "required_debt_service" | "extra_principal";
      }),
): HouseholdLiquidityShortfallReadModel => {
  if ("constraintId" in value)
    return Object.freeze({
      kind: "all_or_nothing_group",
      ...("origin" in value ? { origin: value.origin } : {}),
      constraintId: String(value.constraintId),
      proposalIds: Object.freeze(value.proposalIds.map(String)),
      claimIds: Object.freeze(value.claimIds.map(String)),
      fundingPolicyId: String(value.fundingPolicyId),
      requestedAmount: moneyDto(value.requestedAmount),
      fundedAmount: moneyDto(value.fundedAmount),
      shortfallAmount: moneyDto(value.shortfallAmount),
      evaluatedAt: value.evaluatedAt,
    });
  return Object.freeze({
    kind: "proposal",
    ...("origin" in value && typeof value.origin === "string"
      ? {
          origin: value.origin as
            | "cash_flow"
            | "required_debt_service"
            | "extra_principal",
        }
      : {}),
    proposalId: String(value.proposalId),
    claimId: String(value.claimId),
    fundingPolicyId: String(value.fundingPolicyId),
    requestedAmount: moneyDto(value.requestedAmount),
    fundedAmount: moneyDto(value.fundedAmount),
    shortfallAmount: moneyDto(value.shortfallAmount),
    evaluatedAt: value.evaluatedAt,
  });
};
const scenarioKinds = {
  cash: new Set([
    "income_growth",
    "expense_inflation",
    "retirement_date",
    "expense_funding_policy",
  ]),
  investments: new Set([
    "investment_return",
    "investment_purchase",
    "fee_rule_binding",
  ]),
  liabilities: new Set(["loan_funding_policy", "extra_principal_payment"]),
} as const;
const filteredScenario = (
  resolved: ResolvedScenario,
  kinds: ReadonlySet<string>,
): ResolvedScenario => {
  const keep = (change: { readonly kind: string }) => kinds.has(change.kind);
  return Object.freeze({
    ...resolved,
    layers: Object.freeze(
      resolved.layers.map((layer) =>
        Object.freeze({
          ...layer,
          changes: Object.freeze(layer.changes.filter(keep)),
        }),
      ),
    ),
    effectiveChanges: Object.freeze(
      Object.fromEntries(
        Object.entries(resolved.effectiveChanges).filter(([, value]) =>
          keep(value.change),
        ),
      ),
    ),
    terminalChanges: Object.freeze(
      Object.fromEntries(
        Object.entries(resolved.terminalChanges).filter(([, value]) =>
          keep(value.change),
        ),
      ),
    ),
  });
};

const scenarioChangesDomain = (resolved: ResolvedScenario, kinds: ReadonlySet<string>): boolean =>
  resolved.layers.some(layer => layer.changes.some(change => kinds.has(change.kind)));

const toReadModel = (
  result: HouseholdForecastSummaryResult,
  compiled: CompiledHouseholdProjection,
  model: PortableModelEnvelope,
  currency: Money["currency"],
  asOf: string,
  dataCutoff: string,
  performance?: PerformanceSession,
  modeledPayroll?: ModeledPayrollReplayBasis,
  openingMode?: HouseholdProjectionCompilerRequest["openingMode"],
  observeSelection?: () => void,
  executionCash?: CompiledHouseholdProjection["cashFlowInput"],
): PersonalHouseholdForecastReadModel => {
  const opening = deriveHouseholdClosingMetrics(
    compiled.reconciledOpeningState,
    currency,
    compiled.standaloneAssets,
  );
  const openingSnapshot: HouseholdOpeningSnapshot = Object.freeze({
    ...(openingMode === undefined ? {} : { authoredOpening: Object.freeze({ version: openingMode, effectiveAt: result.requestedHorizon.start }) }),
    outputCapabilities: Object.freeze(Object.fromEntries(["cash", "investmentValue", "totalAssets", "totalLiabilities", "netWorth"].map(field => [field, Object.freeze({ dependency: "tax_independent" as const, status: "complete" as const, diagnostics: Object.freeze([]) })]))),
    cash: moneyDto(opening.cash),
    investmentValue: moneyDto(opening.investmentValue),
    standaloneAssetValue: moneyDto(opening.standaloneAssetValue),
    totalAssets: moneyDto(opening.totalAssets),
    totalLiabilities: moneyDto(opening.totalLiabilities),
    netWorth: moneyDto(opening.netWorth),
    accounts: Object.freeze(
      Object.values(compiled.reconciledOpeningState.accounts)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((account) =>
          Object.freeze({
            accountId: String(account.id),
            cash: moneyDto(account.cash),
          }),
        ),
    ),
    positions: Object.freeze(
      Object.values(compiled.reconciledOpeningState.positions)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((position) =>
          Object.freeze({
            positionId: String(position.id),
            accountId: String(position.accountId),
            value: moneyDto(positionMarketValue(position)),
          }),
        ),
    ),
    debts: Object.freeze(
      Object.values(compiled.reconciledOpeningState.liabilities)
        .filter((liability) => liability.balance.isPositive())
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((liability) =>
          Object.freeze({
            liabilityId: String(liability.id),
            balance: moneyDto(liability.balance),
          }),
        ),
    ),
  });
  const paid = new Set<string>();
  const debtPayoffs: { loanId: string; scheduledAt: string }[] = [];
  const replayBasis = performance === undefined ? createPortableHouseholdReplayArtifact(result, true, undefined, modeledPayroll, model)
    : performance.measure("application.replay_artifact", () => createPortableHouseholdReplayArtifact(result, true, undefined, modeledPayroll, model));
  readModelSourceAdmissions.set(replayBasis, () => {
    observeSelection?.();
    observeHouseholdForecastSources(result);
  });
  const benefitRows = householdBenefitRows(result);
  const withdrawals = householdWithdrawalRows(result);
  const transport = createForecastDiagnosticTransport({ runId: String(result.runMetadata.runId), inputFingerprint: String(result.runMetadata.inputFingerprint) });
  const points = result.periods.map((period) => {
    const balances = period.debtBalances ?? [];
    const bindings = period.explanationBindings;
    const anchor = createReplayTraceAnchor(`${result.runMetadata.inputFingerprint}:${period.period.start}:${period.period.end}`,
      () => replayHouseholdForecastWindow(result, period.period).periods.flatMap(detail => detail.traceRefs),
      bindings?.rules, bindings?.assumptions, bindings?.events,
      Object.freeze({ basis: replayBasis, start: period.period.start, end: period.period.end }));
    const navigationRefs = Object.freeze([...(bindings?.sources ?? []), anchor]);
    for (const item of balances) {
      const loanId = String(item.loanId);
      if (
        item.openingPrincipal.isPositive() &&
        item.endingPrincipal.isZero() &&
        item.outstandingInterest.isZero() &&
        !paid.has(loanId)
      ) {
        paid.add(loanId);
        debtPayoffs.push({ loanId, scheduledAt: item.scheduledAt });
      }
    }
    const liquidityShortfalls = Object.freeze(
      period.liquidityShortfalls.map(value => {
        const mortgageFunding = mortgageFundingContext(compiled.liabilityInput, String(value.fundingPolicyId));
        return Object.freeze({ ...shortfallDto(value), ...(mortgageFunding ? { mortgageFunding } : {}) });
      }),
    );
    return Object.freeze({
      periodStart: period.period.start,
      ...(withdrawals.has(period.period.start.slice(0, 7)) ? { retirementPayments: immutableConfiguration(withdrawals.get(period.period.start.slice(0, 7))!) } : {}),
      ...(benefitRows.has(period.period.start.slice(0, 7)) ? { benefitIncome: immutableConfiguration(benefitRows.get(period.period.start.slice(0, 7))!) } : {}),
      ...(period.outputCapabilities === undefined ? {} : { outputCapabilities: transport.capabilities(period.outputCapabilities) }),
      periodEnd: period.period.end,
      cash: moneyDto(period.cash),
      investmentValue: moneyDto(period.investmentValue),
      assets: moneyDto(period.assets),
      totalAssets: moneyDto(period.assets),
      liabilities: moneyDto(period.liabilities),
      totalLiabilities: moneyDto(period.liabilities),
      ...(period.revolvingDebtBalances === undefined ? {} : { revolvingDebtBalances: Object.freeze(period.revolvingDebtBalances.map(row => Object.freeze({
        liabilityId: row.liabilityId, family: row.family, balance: moneyDto(row.balance),
        ...(row.chargeBalance === undefined ? {} : { chargeBalance: moneyDto(row.chargeBalance) }),
      }))) }),
      ...(period.issuerCardMinimums === undefined ? {} : { issuerCardMinimums: Object.freeze(period.issuerCardMinimums.map(issuerCardMinimumDto)) }),
      netWorth: moneyDto(period.netWorth),
      debtPrincipalReduction: moneyDto(
        period.principalReduction ?? Money.zero(currency),
      ),
      statementIncome: moneyDto(period.statements.income),
      statementExpenses: moneyDto(period.statements.expenses),
      gains: moneyDto(period.statements.gains),
      operatingCashFlow: moneyDto(period.statements.operatingCashFlow),
      investingCashFlow: moneyDto(period.statements.investingCashFlow),
      financingCashFlow: moneyDto(period.statements.financingCashFlow),
      investmentContributionPrincipal: moneyDto(
        period.contributionPrincipal ?? Money.zero(currency),
      ),
      fees: moneyDto(period.investmentFees ?? Money.zero(currency)),
      unrealizedGain: moneyDto(
        period.unrealizedGain ?? Money.zero(currency),
      ),
      debtBalances: Object.freeze(
        balances.map((item) =>
          Object.freeze({
            loanId: String(item.loanId),
            principal: moneyDto(item.endingPrincipal),
            outstandingInterest: moneyDto(item.outstandingInterest),
          }),
        ),
      ),
      liquidityShortfalls,
      traceIds: Object.freeze(
        navigationRefs.map(ref => ref.traceId).sort(),
      ),
      traceRefs: navigationRefs,
    });
  });
  const diagnostics = Object.freeze(result.diagnostics.map(item => transport.diagnostic(item)));
  return Object.freeze({
    scope: "household",
    status: result.status,
    ...(modeledPayroll?.version === "b1-household-model-replay/v1" ? { requiresConsumerDebtObservation: true as const } : {}),
    ...(result.replay.kernel.executable.participants?.some(ownsRunBoundFsaCash) ? { requiresHealthSourceObservation: true as const } : {}),
    ...(hasBoundRetirementBenefits(result.replay.kernel.executable) ? { requiresBenefitSourceObservation: true as const } : {}),
    ...(hasBoundFixedIncome(result.replay.kernel.executable) ? { requiresFixedIncomeSourceObservation: true as const } : {}),
    ...(hasBoundRetirementCash(result.replay.kernel.executable) ? { requiresRetirementCashSourceObservation: true as const } : {}),
    diagnosticCatalogs: transport.table(),
    requestedHorizon: result.requestedHorizon,
    ...(result.reachedThrough === undefined
      ? {}
      : { reachedThrough: result.reachedThrough }),
    ...(result.stoppedAt === undefined ? {} : { stoppedAt: result.stoppedAt }),
    asOf,
    dataCutoff,
    simulationStart: result.requestedHorizon.start,
    simulationEnd: result.requestedHorizon.end,
    actualForecastBoundary: asOf,
    actualHistoryAvailable: false,
    openingSnapshot,
    retirementMilestones: Object.freeze(
      Object.entries(
        compiled.scenarioBindings.cashFlow?.retirementEvents ?? {},
      ).flatMap(([canonicalEventId, binding]) => {
        const event = (model.objects.Event ?? []).find(
          (candidate) =>
            typeof candidate === "object" &&
            candidate !== null &&
            !Array.isArray(candidate) &&
            String((candidate as Record<string, unknown>).event_id) ===
              canonicalEventId,
        ) as Record<string, unknown> | undefined;
        if (event === undefined) return [];
        return [Object.freeze({
          eventId: canonicalEventId,
          incomeId: binding.incomeId,
          date: binding.baselineDate,
          label:
            typeof event?.name === "string" ? event.name : canonicalEventId,
        })];
      }),
    ),
    points: Object.freeze(points),
    ...(compiled.projectedLaw === undefined ? {} : { projectedLaw: compiled.projectedLaw }),
    contributionCapacities: contributionCapacityReadModel(model, result.state, executionCash),
    contingentPositions: Object.freeze(Object.values(result.state.contingentPositions ?? {}).map(entry => ({ positionId: String(entry.positionId), accountId: String(result.state.positions[entry.positionId]!.accountId), value: moneyDto(result.state.positions[entry.positionId]!.price.times(entry.quantity.amount)) }))),
    liquidityShortfalls: Object.freeze(
      points.flatMap((point) => point.liquidityShortfalls),
    ),
    debtPayoffs: Object.freeze(debtPayoffs),
    diagnostics,
  });
};

interface ExecutedHousehold {
  readonly compiled: CompiledHouseholdProjection;
  readonly executable: ExecutableHouseholdProjection;
  readonly result: HouseholdForecastSummaryResult;
  readonly read: Extract<
    PersonalHouseholdForecastReadModel,
    { status: "completed" | "incomplete" }
  >;
  readonly context: ReturnType<typeof createRunContext>;
}
function sourceScenarioFingerprint(resolved: ResolvedScenario | undefined): string | undefined {
  return resolved !== undefined && (resolved.scenario.scenarioId !== resolved.rootScenarioId ||
    Object.keys(resolved.effectiveChanges).length > 0) ? modeledPayrollKey(resolved) : undefined;
}

function sourceSetObserver(model: PortableModelEnvelope, request: HouseholdProjectionCompilerRequest,
  selected: HouseholdProjectionCompilerRequest, context: RunContext, resolved: ResolvedScenario | undefined): () => void {
  const scenarioFingerprint = sourceScenarioFingerprint(resolved);
  const selection = canonicalSerialize(selected);
  return () => {
    const observed = resolveHouseholdOriginalSources(model, request, context, scenarioFingerprint);
    if (canonicalSerialize(observed) !== selection)
      throw new ValidationError({ severity: "error", code: "HOUSEHOLD_SOURCE_SELECTION_CHANGED",
        message: "The published source selection changed. Update the forecast to observe the new publication.",
        entityType: "household_projection" });
  };
}

const executeInternal = (
  model: PortableModelEnvelope,
  request: HouseholdForecastRequest,
  resolved?: ResolvedScenario,
  observer?: PerformanceObserver,
  performance?: PerformanceSession,
): {
  readonly compiled?: CompiledHouseholdProjection;
  readonly executable?: ExecutableHouseholdProjection;
  readonly result?: HouseholdForecastSummaryResult;
  readonly read: PersonalHouseholdForecastReadModel;
  readonly context?: ReturnType<typeof createRunContext>;
  readonly observeSelection?: () => void;
} => {
  try {
    const selected = boundary(request.compiler);
    if (selected === undefined)
      return {
        read: Object.freeze({
          scope: "household",
          status: "unavailable",
          message: "A household execution boundary is required.",
          diagnostics: Object.freeze([]),
        }),
      };
    const embeddedRoot =
      resolved !== undefined &&
      Array.isArray(model.objects.Scenario) &&
      model.objects.Scenario.some(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          !Array.isArray(item) &&
          (item as Record<string, unknown>).scenario_id ===
            String(resolved.rootScenarioId),
      );
    const baseCompiler =
      resolved === undefined || !embeddedRoot
        ? request.compiler
        : Object.freeze({
            ...request.compiler,
            ...(request.compiler.cashFlow === undefined
              ? {}
              : {
                  cashFlow: {
                    ...request.compiler.cashFlow,
                    scenarioId: String(resolved.rootScenarioId),
                  },
                }),
            ...(request.compiler.investments === undefined
              ? {}
              : {
                  investments: {
                    ...request.compiler.investments,
                    scenarioId: String(resolved.rootScenarioId),
                  },
                }),
            ...(request.compiler.liabilities === undefined
              ? {}
              : {
                  liabilities: {
                    ...request.compiler.liabilities,
                    scenarioId: String(resolved.rootScenarioId),
                  },
                }),
          });
    const buildTemplate = () => ({
      asOf: instant(`${request.asOf}T00:00:00.000Z`),
      dataCutoff: instant(`${request.dataCutoff}T00:00:00.000Z`),
      simulationStart: instant(`${selected.simulationStart}T00:00:00.000Z`),
      simulationEnd: instant(`${selected.simulationEnd}T00:00:00.000Z`),
      baseCurrency: Currency.of(selected.baseCurrency),
    });
    let compiler = baseCompiler;
    if (baseCompiler.originalSourceSet !== undefined) {
      const root = selectScenario(model, { capabilityName: "household_projection", executionLabel: "Household",
        ...(selected.scenarioId === undefined ? {} : { scenarioId: selected.scenarioId }),
        simulationStart: selected.simulationStart, simulationEnd: selected.simulationEnd });
      if (root.status !== "compiled") return {
        read: Object.freeze({ scope: "household", status: "unavailable",
          message: root.diagnostics.map(item => item.message).join("; "), diagnostics: root.diagnostics }),
      };
      compiler = resolveHouseholdOriginalSources(model, baseCompiler, createRunContext({
        ...buildTemplate(), runId: runId(request.runIdentity), scenarioId: resolved?.scenario.scenarioId ?? scenarioId(root.value.id),
      }), sourceScenarioFingerprint(resolved));
    }
    let selectedFsaRun: SelectedFsaRunBinding | undefined;
    if (compiler.fsaCashSource !== undefined) {
      validateForecastBoundary(compiler, buildTemplate());
      const openingFailure = selectedHealthOpeningFailure(model, compiler);
      if (openingFailure !== undefined) return {
        read: Object.freeze({ scope: "household", status: "unavailable",
          message: openingFailure.diagnostics.map(item => item.message).join("; "), diagnostics: openingFailure.diagnostics }),
      };
    }
    if (compiler.fsaCashSource !== undefined && compiler.fsaCashSource.version !== "fsa-cash-run-reference/v1") {
      const rootScenario = boundary(compiler)?.scenarioId;
      const root = selectScenario(model, { capabilityName: "household_projection", executionLabel: "Household",
        ...(rootScenario === undefined ? {} : { scenarioId: rootScenario }),
        simulationStart: selected.simulationStart, simulationEnd: selected.simulationEnd });
      if (root.status !== "compiled") return {
        read: Object.freeze({ scope: "household", status: "unavailable", message: root.diagnostics.map(item => item.message).join("; "),
          diagnostics: root.diagnostics }),
      };
      const template = buildTemplate();
      selectedFsaRun = qualifySelectedFsaRun(model, compiler.fsaCashSource, createRunContext({
        ...template, runId: runId(request.runIdentity), scenarioId: resolved?.scenario.scenarioId ?? scenarioId(root.value.id),
      }));
    }
    const compiledResult = compileHouseholdProjection(model, compiler, observer, selectedFsaRun);
    if (compiledResult.status !== "compiled")
      return {
        read: Object.freeze({
          scope: "household",
          status: "unavailable",
          message: compiledResult.diagnostics
            .map((item) => item.message)
            .join("; "),
          diagnostics: compiledResult.diagnostics,
        }),
      };
    const compiled = compiledResult.value;
    const template = buildTemplate();
    validateForecastBoundary(compiler, template);
    const context = createRunContext({
      runId: runId(request.runIdentity),
      scenarioId: resolved?.scenario.scenarioId ?? scenarioId(compiled.scenarioIdentity),
      ...template,
    });
    const executable = forecastExecutable(compiled, model, compiler, context, context.runId, resolved, selectedFsaRun);
    const kernel = executable.executionKernel === undefined
      ? compileHouseholdKernel(executable, context.simulationStart)
      : executable.executionKernel;
    const result = runHouseholdForecastSummary({ kernel, overlay: executable, runContext: context }, observer);
    const manifest = payrollManifest(executable);
    const boundDebt = hasBoundConsumerDebt(executable);
    const boundLifecycleCash = hasBoundRetirementCash(executable);
    const modeledPayroll: ModeledPayrollReplayBasis | undefined = manifest.length === 0 && !boundDebt && compiler.fsaCashSource === undefined && compiler.benefitSources === undefined && !compiler.fixedIncomeSources?.length && !boundLifecycleCash ? undefined : immutableConfiguration({
      version: boundDebt ? "b1-household-model-replay/v1" : compiler.fsaCashSource !== undefined ? "health-household-model-replay/v1"
        : compiler.benefitSources !== undefined ? "benefit-household-model-replay/v1" : compiler.fixedIncomeSources?.length ? "fixed-income-household-model-replay/v1"
        : boundLifecycleCash ? "retirement-cash-household-model-replay/v1" : "modeled-payroll-replay/v1",
      issuer: "application-household/v1", payload: {
        modelFingerprint: modeledPayrollKey(model), request: { ...request, compiler: baseCompiler.originalSourceSet === undefined ? compiler : baseCompiler },
        ...(resolved === undefined ? {} : { resolved }), contextFingerprint: modeledPayrollKey(context), manifest,
      },
    });
    const observeSelection = baseCompiler.originalSourceSet === undefined ? undefined :
      sourceSetObserver(model, baseCompiler, compiler, context, resolved);
    return {
      compiled,
      executable,
      result,
      context,
      ...(observeSelection === undefined ? {} : { observeSelection }),
      read: (performance ?? createPerformanceSession()).measure("application.read_model", () => toReadModel(
        result,
        compiled,
        model,
        context.baseCurrency,
        context.asOf,
        context.dataCutoff,
        performance,
        modeledPayroll,
        compiler.openingMode,
        observeSelection,
        executable.cashFlowInput,
      )),
    };
  } catch (error) {
    const diagnostics =
      error instanceof ValidationError ? error.issues : Object.freeze([]);
    return {
      read: Object.freeze({
        scope: "household",
        status: "unavailable",
        message:
          error instanceof Error
            ? error.message
            : "Household forecast could not be executed.",
        diagnostics,
        ...(error instanceof ValidationError ? {} : { executionError: true as const }),
      }),
    };
  }
};

const execute = (
  model: PortableModelEnvelope,
  request: HouseholdForecastRequest,
  resolved?: ResolvedScenario,
  observer?: PerformanceObserver,
): ReturnType<typeof executeInternal> => {
  const records: Parameters<PerformanceObserver["sink"]["record"]>[0][] = [];
  const scopedObserver = observer === undefined ? undefined : {
    clock: observer.clock, context: observer.context,
    sink: { record: (record: Parameters<PerformanceObserver["sink"]["record"]>[0]) => { records.push(record); } },
  };
  const performance = createPerformanceSession(scopedObserver);
  let execution: ReturnType<typeof executeInternal> | undefined;
  try {
    execution = performance.measure("forecast.total", () => executeInternal(model, request, resolved, scopedObserver, performance));
  } finally {
    performance.finish();
    if (observer !== undefined) {
      try {
        const context = Object.freeze({ ...observer.context,
          status: execution?.read.status === "unavailable" && execution.read.executionError ? "error" : execution?.read.status ?? "error",
          ...(execution?.read.status === "completed" || execution?.read.status === "incomplete"
            ? { reachedThrough: execution.read.reachedThrough } : {}),
        });
        // Browser transport belongs to the sender, outside financial execution.
        if (context.executionLocation !== "browser_worker")
          records.push({ phase: "transport.serialization", availability: "not_applicable", context });
        for (const record of records) {
          try { observer.sink.record(Object.freeze({ ...record, context })); } catch { /* Diagnostic-only. */ }
        }
      } catch { /* Diagnostic transformation cannot affect the forecast. */ }
    }
  }
  try {
    const forecast = execution.result;
    if (forecast !== undefined) {
      const admit = () => {
        execution?.observeSelection?.();
        observeHouseholdForecastSources(forecast);
      };
      admit();
      outwardSourceAdmissions.set(execution.read, admit);
    }
    return execution;
  } catch (error) {
    const diagnostics = error instanceof ValidationError ? error.issues : Object.freeze([]);
    return { read: Object.freeze({ scope: "household", status: "unavailable",
      ...(error instanceof ValidationError ? {} : { executionError: true as const }),
      message: "Household source evidence is unavailable or changed. Run the forecast again.", diagnostics }) };
  }
};

/** Reobserve the original artifacts after application/worker packaging. One
 * artifact covers the full committed history, including terminal-only deltas. */
const outwardSourceAdmissions = new WeakMap<object, () => void>();
export const observeHouseholdReadModelSources = (
  result: PersonalHouseholdForecastReadModel | PersonalHouseholdScenarioComparisonReadModel,
  model: PortableModelEnvelope,
): void => {
  const admitResult = outwardSourceAdmissions.get(result);
  if (admitResult !== undefined) { admitResult(); return; }
  const points = "scope" in result ? result.status === "unavailable" ? [] : result.points
    : result.alternatives.flatMap(alternative => alternative.points.flatMap(point => [point.baseline, point.alternative]));
  const seen = new Set<unknown>();
  for (const point of points) for (const ref of point.traceRefs) {
    const basis = (ref.replayArtifact as { readonly basis?: unknown } | undefined)?.basis;
    if (basis === undefined || seen.has(basis)) continue;
    seen.add(basis);
    const admit = typeof basis === "object" && basis !== null ? readModelSourceAdmissions.get(basis) : undefined;
    if (admit) admit();
    else restoreHouseholdForecastEvidence(basis, model);
  }
};
export const runPersonalHouseholdForecast = (
  model: PortableModelEnvelope,
  request: HouseholdForecastRequest,
  observer?: PerformanceObserver,
): PersonalHouseholdForecastReadModel => execute(model, request, undefined, observer).read;

export interface PersonalHouseholdScenarioComparisonRequest {
  readonly scenarios?: readonly ExecutableScenario[];
  readonly baselineScenarioId?: ScenarioId;
  readonly baseline: {
    readonly name: string;
    readonly model: PortableModelEnvelope;
    readonly request: HouseholdForecastRequest;
  };
  readonly alternatives: readonly {
    readonly name: string;
    readonly model: PortableModelEnvelope;
    readonly request: HouseholdForecastRequest;
    readonly scenarioId?: ScenarioId;
  }[];
}
export interface HouseholdMetricDelta {
  readonly cash: HouseholdMoneyReadModel;
  readonly investmentValue: HouseholdMoneyReadModel;
  readonly assets: HouseholdMoneyReadModel;
  readonly totalAssets: HouseholdMoneyReadModel;
  readonly liabilities: HouseholdMoneyReadModel;
  readonly totalLiabilities: HouseholdMoneyReadModel;
  readonly netWorth: HouseholdMoneyReadModel;
}
export interface PersonalHouseholdScenarioComparisonReadModel {
  readonly diagnosticCatalogs?: readonly ForecastCatalogTable[];
  readonly status: "completed" | "incomplete" | "unavailable";
  readonly executionError?: true;
  readonly baselineName: string;
  readonly alternatives: readonly {
    readonly name: string;
    readonly declaredDifference?: "major_asset_debt_addition";
    readonly status: "completed" | "incomplete";
    readonly comparedThrough?: string;
    readonly configurationDifferences: readonly ScenarioConfigurationDifference[];
    readonly appliedRuleDifferences: {
      readonly baselineOnly: readonly string[];
      readonly alternativeOnly: readonly string[];
    };
    readonly points: readonly {
      readonly periodStart: string;
      readonly periodEnd: string;
      readonly baseline: HouseholdForecastPoint;
      readonly alternative: HouseholdForecastPoint;
      readonly deltas: HouseholdMetricDelta;
      readonly relatedDifferenceIds: readonly string[];
      readonly traceRefs: readonly CalculationTraceRef[];
    }[];
  }[];
  readonly diagnostics: readonly HouseholdDiagnostic[];
  readonly message?: string;
}
const scenarioDefinition = (
  id: ScenarioId,
  start: string,
  end: string,
): ExecutableScenario =>
  Object.freeze({
    scenarioId: id,
    name: String(id),
    horizon: Object.freeze({
      start: instant(`${start}T00:00:00.000Z`),
      end: instant(`${end}T00:00:00.000Z`),
    }),
    timestep: "monthly",
    enabled: true,
    stochastic: false,
    simulationCount: 1,
    changes: Object.freeze([]),
  });
const addScenario = (
  catalog: readonly ExecutableScenario[] | undefined,
  id: ScenarioId,
  start: string,
  end: string,
): readonly ExecutableScenario[] =>
  catalog === undefined
    ? Object.freeze([scenarioDefinition(id, start, end)])
    : catalog;
const commonBoundary = (
  left: ExecutedHousehold,
  right: ExecutedHousehold,
  leftRoot: ScenarioId,
  rightRoot: ScenarioId,
  allowDeclaredOpeningVariant = false,
): void => {
  const a = left.context;
  const b = right.context;
  const household = (item: ExecutedHousehold) =>
    String(
      item.compiled.cashFlowInput?.householdId ??
        item.compiled.investmentInput?.householdId ??
        item.compiled.liabilityInput?.householdId,
    );
  const economic = (item: ExecutedHousehold) => {
    const { scenarioIdentity: _scenarioIdentity, executionKernel: _executionKernel, participants, ...base } = item.compiled;
    return canonicalSerialize({ ...base, participants: participants?.map(({ id, version, economicInputs }) => ({ id, version, economicInputs })) });
  };
  if (
    String(leftRoot) !== String(rightRoot) ||
    a.baseCurrency.code !== b.baseCurrency.code ||
    a.asOf !== b.asOf ||
    a.dataCutoff !== b.dataCutoff ||
    a.simulationStart !== b.simulationStart ||
    a.simulationEnd !== b.simulationEnd ||
    household(left) !== household(right) ||
    (!allowDeclaredOpeningVariant && economic(left) !== economic(right))
  )
    throw new ValidationError({
      severity: "error",
      code: "HOUSEHOLD_SCENARIO_INCOMPATIBLE",
      message:
        "Compared household scenarios require identical base economics, scope, currency, execution boundaries, opening state, policy, and horizon; only scenario overlays and run identity may differ.",
      entityType: "household_projection",
    });
};

export interface MajorAssetDebtAddition {
  readonly asset: Record<string, unknown>;
  readonly liability: Record<string, unknown>;
  readonly profile: LiabilityExecutionProfile;
}

/** Compares only a declared projection-start asset and its matching fixed debt. */
export const comparePersonalHouseholdMajorAssetDebtAddition = (
  model: PortableModelEnvelope,
  request: HouseholdForecastRequest,
  addition: MajorAssetDebtAddition,
): PersonalHouseholdScenarioComparisonReadModel => {
  const assetId = String(addition.asset.asset_id ?? "");
  const liabilityId = String(addition.liability.liability_id ?? "");
  const reject = (message: string): PersonalHouseholdScenarioComparisonReadModel =>
    Object.freeze({ status: "unavailable", baselineName: "Current plan", alternatives: Object.freeze([]), diagnostics: Object.freeze([]), message });
  if (request.compiler.originalSourceSet !== undefined)
    return reject("This asset and debt what-if changes the household model. A published comparison for that model is required.");
  if (!assetId || !liabilityId || addition.profile.liabilityId !== liabilityId || String(addition.liability.collateral_id) !== assetId)
    return reject("A major asset/debt alternative requires one declared asset, one collateralized liability, and its matching execution profile.");
  if (addition.asset.acquisition_date !== undefined || addition.asset.current_value === undefined || addition.asset.liquidity_class === undefined || addition.liability.rate_type !== "fixed" || addition.liability.payment_frequency !== "monthly" || addition.liability.maturity_date !== undefined)
    return reject("The opening-state asset/debt alternative must use a static valued asset and fixed monthly debt without an independent maturity date.");
  const assets = [...(model.objects.Asset ?? []), addition.asset as never];
  const liabilities = [...(model.objects.Liability ?? []), addition.liability as never];
  const alternativeModel = Object.freeze({ ...model, objects: Object.freeze({ ...model.objects, Asset: Object.freeze(assets), Liability: Object.freeze(liabilities) }) });
  const liabilitiesRequest = request.compiler.liabilities;
  if (liabilitiesRequest === undefined) return reject("A liability execution boundary is required for the major asset/debt alternative.");
  const alternativeRequest: HouseholdForecastRequest = Object.freeze({
    ...request,
    runIdentity: `${request.runIdentity.slice(0, -1)}9`,
    compiler: Object.freeze({ ...request.compiler, liabilities: Object.freeze({ ...liabilitiesRequest, executionProfiles: Object.freeze([...liabilitiesRequest.executionProfiles, addition.profile]) }) }),
  });
  return compareMajorAssetDebtAddition({
    baseline: { name: "Current plan", model, request },
    alternatives: [{ name: "Add major asset financed by fixed debt at projection start", model: alternativeModel, request: alternativeRequest }],
  });
};

export const comparePersonalHouseholdScenarios = (
  request: PersonalHouseholdScenarioComparisonRequest,
): PersonalHouseholdScenarioComparisonReadModel => {
  return compareHouseholds(request);
};

const compareMajorAssetDebtAddition = (request: PersonalHouseholdScenarioComparisonRequest): PersonalHouseholdScenarioComparisonReadModel =>
  compareHouseholds(request, "major_asset_debt_addition");

const compareHouseholds = (
  request: PersonalHouseholdScenarioComparisonRequest,
  declaredDifference?: "major_asset_debt_addition",
  preparedBaseline?: ReturnType<typeof execute>,
): PersonalHouseholdScenarioComparisonReadModel => {
  const first = boundary(request.baseline.request.compiler);
  if (first === undefined)
    return Object.freeze({
      status: "unavailable",
      baselineName: request.baseline.name,
      alternatives: Object.freeze([]),
      diagnostics: Object.freeze([]),
      message: "A household execution boundary is required.",
    });
  const baselineId =
    request.baselineScenarioId ??
    makeScenarioId(
      request.baseline.request.compiler.cashFlow?.scenarioId ??
        request.baseline.request.compiler.investments?.scenarioId ??
        request.baseline.request.compiler.liabilities?.scenarioId ??
        "f15c0000-0000-4000-8000-000000000001",
    );
  const catalog = addScenario(
    request.scenarios,
    baselineId,
    first.simulationStart,
    first.simulationEnd,
  );
  try {
    const baselineResolved = resolveScenario(catalog, baselineId);
    const baseline = preparedBaseline ?? execute(
      request.baseline.model,
      request.baseline.request,
      baselineResolved,
    );
    const baselineIssues = baseline.read.diagnostics.map(issue => Object.freeze({...issue,
      comparisonLeg:0, comparisonRunId:request.baseline.request.runIdentity, scenarioId:baselineId}));
    if (
      baseline.result === undefined ||
      baseline.context === undefined ||
      baseline.read.status === "unavailable"
    )
      return Object.freeze({
        status: "unavailable",
        baselineName: request.baseline.name,
        alternatives: Object.freeze([]),
        diagnostics: Object.freeze(baselineIssues),
        ...(baseline.read.status === "unavailable" && baseline.read.executionError ? { executionError: true as const } : {}),
        message:
          baseline.read.status === "unavailable"
            ? baseline.read.message
            : "Baseline household projection is unavailable.",
      });
    const alternatives: PersonalHouseholdScenarioComparisonReadModel["alternatives"][number][] =
      [];
    const committed = [{ read: baseline.read, model: request.baseline.model }];
    const release = (result: PersonalHouseholdScenarioComparisonReadModel): PersonalHouseholdScenarioComparisonReadModel => {
      const admit = () => { for (const { read, model } of committed) observeHouseholdReadModelSources(read, model); };
      admit();
      outwardSourceAdmissions.set(result, admit);
      return result;
    };
    const diagnosticCatalogs: ForecastCatalogTable[] = baseline.read.diagnosticCatalogs ? [baseline.read.diagnosticCatalogs] : [];
    const diagnostics: HouseholdDiagnostic[] = [
      ...baselineIssues,
    ];
    let overall: "completed" | "incomplete" = baseline.result.status;
    for (const [index,item] of request.alternatives.entries()) {
      const id = item.scenarioId ?? baselineId;
      const resolved = resolveScenario(catalog, id);
      const alternative = execute(item.model, item.request, resolved);
      const alternativeIssues = alternative.read.diagnostics.map(issue => Object.freeze({...issue,
        comparisonLeg:index+1, comparisonRunId:item.request.runIdentity, scenarioId:id}));
      if (
        alternative.result === undefined ||
        alternative.context === undefined ||
        alternative.read.status === "unavailable"
      )
        return Object.freeze({
          status: "unavailable",
          baselineName: request.baseline.name,
          alternatives: Object.freeze([]),
          diagnostics: Object.freeze([
            ...diagnostics,
            ...alternativeIssues,
          ]),
          ...(alternative.read.status === "unavailable" && alternative.read.executionError ? { executionError: true as const } : {}),
          message:
            alternative.read.status === "unavailable"
              ? alternative.read.message
              : `Alternative ${item.name} is unavailable.`,
        });
      committed.push({ read: alternative.read, model: item.model });
      const sourceSelected = request.baseline.request.compiler.originalSourceSet !== undefined ||
        item.request.compiler.originalSourceSet !== undefined;
      // Selected originals may differ by scenario. Compare only the same saved
      // model, authored setup and opening state on one published run.
      if (sourceSelected && (baseline.context.runId !== alternative.context.runId ||
          canonicalSerialize(request.baseline.model) !== canonicalSerialize(item.model) ||
          canonicalSerialize(request.baseline.request.compiler) !== canonicalSerialize(item.request.compiler) ||
          canonicalSerialize(baseline.compiled?.reconciledOpeningState) !== canonicalSerialize(alternative.compiled?.reconciledOpeningState) ||
          canonicalSerialize(baseline.compiled?.contentionPolicy ?? null) !== canonicalSerialize(alternative.compiled?.contentionPolicy ?? null) ||
          baseline.read.openingSnapshot.authoredOpening?.version !== alternative.read.openingSnapshot.authoredOpening?.version))
        throw new ValidationError({ severity: "error", code: "HOUSEHOLD_SOURCE_COMPARISON_INCOMPATIBLE",
          message: "Published comparisons require the same run, saved model, forecast setup and opening state.",
          entityType: "household_projection" });
      commonBoundary(
        baseline as ExecutedHousehold,
        alternative as ExecutedHousehold,
        baselineResolved.rootScenarioId,
        resolved.rootScenarioId,
        sourceSelected || declaredDifference === "major_asset_debt_addition",
      );
      const differences = deriveScenarioConfigurationDifferences(
        baselineResolved,
        resolved,
        (baseline as ExecutedHousehold).executable,
        (alternative as ExecutedHousehold).executable,
      );
      const count = Math.min(
        baseline.result.periods.length,
        alternative.result.periods.length,
      );
      const points = Array.from({ length: count }, (_, index) => {
        const left = baseline.result!.periods[index]!;
        const right = alternative.result!.periods[index]!;
        if (
          left.period.start !== right.period.start ||
          left.period.end !== right.period.end
        )
          throw new ValidationError({
            severity: "error",
            code: "HOUSEHOLD_SCENARIO_HORIZON_MISMATCH",
            message: "Household scenario period structures must match.",
            entityType: "household_projection",
          });
        const basePoint = (
          baseline.read as Extract<
            PersonalHouseholdForecastReadModel,
            { status: "completed" | "incomplete" }
          >
        ).points[index]!;
        const alternativePoint = (
          alternative.read as Extract<
            PersonalHouseholdForecastReadModel,
            { status: "completed" | "incomplete" }
          >
        ).points[index]!;
        const deltas = Object.freeze({
          cash: moneyDto(right.cash.minus(left.cash)),
          investmentValue: moneyDto(
            right.investmentValue.minus(left.investmentValue),
          ),
          assets: moneyDto(right.assets.minus(left.assets)),
          totalAssets: moneyDto(right.assets.minus(left.assets)),
          liabilities: moneyDto(right.liabilities.minus(left.liabilities)),
          totalLiabilities: moneyDto(right.liabilities.minus(left.liabilities)),
          netWorth: moneyDto(right.netWorth.minus(left.netWorth)),
        });
        // A trace id identifies one calculation source, not one side of a
        // comparison.  Preserve metadata carried by both executions.
        const refs =
          mergeTraceRefs(left.explanationBindings?.sources, right.explanationBindings?.sources, basePoint.traceRefs, alternativePoint.traceRefs) ?? Object.freeze([]);
        return Object.freeze({
          periodStart: left.period.start,
          periodEnd: left.period.end,
          baseline: basePoint,
          alternative: alternativePoint,
          deltas,
          relatedDifferenceIds: deriveRelatedScenarioDifferenceIds(
            differences,
            refs,
            Object.values(deltas).some((delta) => delta.amount !== "0"),
          ),
          traceRefs: Object.freeze([...basePoint.traceRefs, ...alternativePoint.traceRefs]),
        });
      });
      if (
        alternative.result.status === "incomplete" ||
        baseline.result.status === "incomplete"
      )
        overall = "incomplete";
      diagnostics.push(...alternativeIssues);
      if (alternative.read.diagnosticCatalogs) {
        const table = alternative.read.diagnosticCatalogs;
        const existing = diagnosticCatalogs.find(candidate => candidate.source.runId === table.source.runId && candidate.source.inputFingerprint === table.source.inputFingerprint);
        if (!existing) diagnosticCatalogs.push(table);
        else if (existing.entries.length !== table.entries.length || existing.entries.some((entry, index) => entry.id !== table.entries[index]!.id || entry.content !== table.entries[index]!.content))
          throw new Error("FORECAST_CATALOG_MISMATCH: conflicting comparison source catalogs");
      }
      const baselineRules = [
        ...new Set(
          baseline.result.periods.flatMap((period) =>
            period.explanationBindings?.rules ?? [],
          ),
        ),
      ].sort();
      const alternativeRules = [
        ...new Set(
          alternative.result.periods.flatMap((period) =>
            period.explanationBindings?.rules ?? [],
          ),
        ),
      ].sort();
      alternatives.push(
        Object.freeze({
          name: item.name,
          ...(declaredDifference === undefined ? {} : { declaredDifference }),
          status: alternative.result.status,
          ...(points.length === 0
            ? {}
            : { comparedThrough: points[points.length - 1]!.periodEnd }),
          configurationDifferences: Object.freeze(differences),
          appliedRuleDifferences: deriveAppliedRuleDifferences(
            baselineRules,
            alternativeRules,
          ),
          points: Object.freeze(points),
        }),
      );
    }
    return release(Object.freeze({
      status: overall,
      baselineName: request.baseline.name,
      alternatives: Object.freeze(alternatives),
      diagnosticCatalogs: Object.freeze(diagnosticCatalogs),
      diagnostics: Object.freeze(diagnostics),
    }));
  } catch (error) {
    const diagnostics =
      error instanceof ValidationError ? error.issues : Object.freeze([]);
    return Object.freeze({
      status: "unavailable",
      baselineName: request.baseline.name,
      alternatives: Object.freeze([]),
      diagnostics,
      message:
        error instanceof Error
          ? error.message
          : "Household scenario comparison could not be executed.",
      ...(error instanceof ValidationError ? {} : { executionError: true as const }),
    });
  }
};

const intentScope = (
  intent: ExecutableScenarioIntent,
): ScenarioExecutionScope | undefined => {
  const scopes = new Set(
    intent.changes.map((change) =>
      (
        [
          "income_growth",
          "expense_inflation",
          "retirement_date",
          "expense_funding_policy",
        ] as const
      ).includes(change.kind as never)
        ? "cash_flow"
        : (
              [
                "investment_return",
                "investment_purchase",
                "fee_rule_binding",
              ] as const
            ).includes(change.kind as never)
          ? "investments"
          : "liabilities",
    ),
  );
  return scopes.size === 1 ? [...scopes][0] : undefined;
};

/** Application-owned bridge from existing scenario intents to reconciled household comparisons. */
export const comparePersonalHouseholdScenarioIntents = (
  model: PortableModelEnvelope,
  baselineRequest: HouseholdForecastRequest,
  intents: readonly ExecutableScenarioIntent[],
): PersonalHouseholdScenarioComparisonReadModel => {
  const unavailable = (
    diagnostics: readonly (ValidationIssue | CapabilityDiagnostic)[],
    message: string,
  ): PersonalHouseholdScenarioComparisonReadModel =>
    Object.freeze({
      status: "unavailable",
      baselineName: "Current plan",
      alternatives: Object.freeze([]),
      diagnostics: Object.freeze([...diagnostics]),
      message,
    });
  const selectedBaseline = baselineRequest.compiler.originalSourceSet === undefined
    ? undefined : execute(model, baselineRequest);
  if (selectedBaseline?.read.status === "unavailable") {
    const result = unavailable(selectedBaseline.read.diagnostics, selectedBaseline.read.message);
    return selectedBaseline.read.executionError ? Object.freeze({ ...result, executionError: true }) : result;
  }
  const compiled = selectedBaseline?.compiled;
  const ordinary = compiled === undefined ? compileHouseholdProjection(model, baselineRequest.compiler) : undefined;
  if (ordinary && ordinary.status !== "compiled")
    return unavailable(ordinary.diagnostics, ordinary.diagnostics.map((item) => item.message).join("; "));
  const baseProjection = compiled ?? (ordinary?.status === "compiled" ? ordinary.value : undefined);
  if (!baseProjection) return unavailable([], "The baseline household projection is unavailable.");
  const selected = boundary(baselineRequest.compiler);
  if (selected === undefined)
    return unavailable([], "A household execution boundary is required.");
  const rootId = makeScenarioId(
    baselineRequest.compiler.cashFlow?.scenarioId ??
      baselineRequest.compiler.investments?.scenarioId ??
      baselineRequest.compiler.liabilities?.scenarioId ??
      baseProjection.scenarioIdentity,
  );
  const root = scenarioDefinition(
    rootId,
    selected.simulationStart,
    selected.simulationEnd,
  );
  const scenarios: ExecutableScenario[] = [root];
  for (const intent of intents) {
    const scope = intentScope(intent);
    if (scope === undefined)
      return unavailable(
        [],
        `Scenario ${intent.name} spans unsupported intent scopes.`,
      );
    const base =
      scope === "cash_flow" && baseProjection.cashFlowInput !== undefined
        ? {
            scope,
            compiled: {
              input: baseProjection.cashFlowInput,
              openingState: baseProjection.reconciledOpeningState,
              scenarioIdentity: baseProjection.scenarioIdentity,
              executionMonths: baseProjection.executionMonths,
              scenarioBindings: baseProjection.scenarioBindings.cashFlow!,
            },
          }
        : scope === "investments" &&
            baseProjection.investmentInput !== undefined
          ? {
              scope,
              compiled: {
                input: baseProjection.investmentInput,
                openingState: baseProjection.reconciledOpeningState,
                primitiveState: baseProjection.reconciledPrimitiveState,
                scenarioIdentity: baseProjection.scenarioIdentity,
                executionMonths: baseProjection.executionMonths,
                scenarioBindings: baseProjection.scenarioBindings.investments!,
              },
              compilerRequest: baselineRequest.compiler.investments,
            }
          : scope === "liabilities" &&
              baseProjection.liabilityInput !== undefined
            ? {
                scope,
                compiled: {
                  input: baseProjection.liabilityInput,
                  openingState: baseProjection.reconciledOpeningState,
                  primitiveState: baseProjection.reconciledPrimitiveState,
                  scenarioIdentity: baseProjection.scenarioIdentity,
                  executionMonths: baseProjection.executionMonths,
                  inactiveLiabilityIds: Object.freeze([]),
                  capabilityDiagnostics: Object.freeze([]),
                  scenarioBindings:
                    baseProjection.scenarioBindings.liabilities!,
                },
                compilerRequest: baselineRequest.compiler.liabilities,
              }
            : undefined;
    if (base === undefined)
      return unavailable(
        [],
        `Scenario ${intent.name} targets an unauthored household domain.`,
      );
    const boundIntent =
      intent.baseScenarioId === undefined
        ? { ...intent, baseScenarioId: rootId }
        : intent;
    const result = compileExecutableScenario(
      model,
      base as never,
      {
        start: `${selected.simulationStart}T00:00:00.000Z`,
        end: `${selected.simulationEnd}T00:00:00.000Z`,
      },
      boundIntent,
    );
    if (result.status !== "compiled")
      return unavailable(
        result.diagnostics,
        result.diagnostics.map((item) => item.message).join("; "),
      );
    scenarios.push(result.value);
  }
  return compareHouseholds({
    scenarios: Object.freeze(scenarios),
    baselineScenarioId: rootId,
    baseline: { name: "Current plan", model, request: baselineRequest },
    alternatives: Object.freeze(
      intents.map((intent, index) => ({
        name: intent.name,
        model,
        request: {
          ...baselineRequest,
          runIdentity: baselineRequest.compiler.originalSourceSet?.runId ??
            `${baselineRequest.runIdentity.slice(0, -12)}${String(index + 31).padStart(12, "0")}`,
        },
        scenarioId: makeScenarioId(intent.scenarioId),
      })),
    ),
  }, undefined, selectedBaseline);
};
