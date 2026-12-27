import type { PortableModelEnvelope } from "../../model/modelVersion.js";
import { withContributionYearSchedule, withAnnualFilingStatus } from "../contributionYearFacts.js";
import type { ContributionPolicy } from "../../simulation/contributions.js";
import { compileDomainMechanics, hasDomainMechanics } from "./domainMechanics.js";
import { compileMortgageLifecycle } from "./mortgageLifecycle.js";
import { supportsD1SpouseHsaScope, durablePayrollAllocations } from "./payrollAuthoring.js";
import { createWorkplaceEventParticipant } from "../../simulation/workplaceEvents.js";
import { createPerformanceSession, type PerformanceObserver, type PerformanceSession } from "../../diagnostics/performance.js";
import { canonicalSerialize } from "../../simulation/run.js";
import { compileHouseholdKernel, immutableConfiguration, type CompiledHouseholdKernel } from "../../simulation/r3/compiledHousehold.js";
import { instant } from "../../time/index.js";
import { reconcileHouseholdOpeningState, reconcileHouseholdPrimitiveState } from "../../simulation/householdProjection.js";
import { buildHouseholdScheduledPlan, type HouseholdContentionPolicy } from "../../simulation/intraperiodScheduler.js";
import { compileHouseholdCashFlow, type CashFlowCompilerRequest, type CashFlowScenarioBindings, type CompiledCashFlow } from "./cashFlow.js";
import { registerModeledPayrollCompiler, readModeledIncomeBinding, modeledPayrollKey, withoutModeledPayroll, type ModeledPayrollBinding, type ModeledPayrollReference } from "../../simulation/d2/integration/householdWages/modeledPayroll.js";
import { compileInvestments, type InvestmentCompilerRequest, type CompiledInvestments } from "./investments.js";
import { compileLiabilities, type LiabilityCompilerRequest, type CompiledLiabilities } from "./liabilities.js";
import type { ConsumerDebtSourceBinding } from "./b1Sources.js";
import { selectedFsaRunMembers, selectedFsaRunParticipant, type FsaCashRunReference, type SelectedFsaRunBinding } from "./healthSources.js";
import type { CapabilityDiagnostic, CompileResult } from "./types.js";
import { compileHouseholdTax, type HouseholdTaxCompilerRequest } from "./tax.js";
import { createHouseholdTaxParticipant, taxCreditPositionIds } from "../../simulation/tax.js";
import type { HouseholdKernelParticipant } from "../../simulation/householdExecution.js";
import type { HouseholdPensionSelection } from "../../simulation/d2/retirement/benefits/pensionOriginalBinding/household.js";
import type { FixedIncomeSelection } from "../../simulation/d2/fixedIncome/settlementQualification.js";
import type { SelectedRetirementCashOriginal } from "../../simulation/d2/integration/retirementCash/index.js";
import type { EducationCashSelection, EducationRothSelection } from "../../simulation/d2/integration/retirementLifecycle/educationSelection.js";
import { workplaceCashSelections, type WorkplaceCashSource } from "../../simulation/d2/integration/retirementLifecycle/workplaceSelection.js";
import type { IraConversionSelection } from "../../simulation/d2/integration/retirementLifecycle/iraConversionSelection.js";
import type { IraCloseoutSelection } from "../../simulation/d2/integration/retirementLifecycle/iraCloseout.js";
import { hasSelectedLifecycleSource, iraCloseoutModelAccounts, workplaceAccountTypes } from "./retirementSources.js";
import type { NativeSsaMedicareOccurrence } from "../../simulation/d2/integration/ssaMedicare/index.js";
import type { SsaOriginalPin } from "../../simulation/d2/retirement/benefits/ssaOriginalBinding/index.js";
import type { MixedMedicareRouteConfiguration } from "../../simulation/d2/integration/medicareRoutes/index.js";
import type { HouseholdSourceSetAddress } from "../householdSourceAddress.js";
import { Currency, money, type Money } from "../../values/index.js";
import { capability, EXACT_DECIMAL, ASSET_TYPES, ASSET_VALUATION_METHODS, canonicalId, objects, preflightCanonicalCollections, resolveHouseholdScope, resolveOwnerScope, UUID, utcDate, type CanonicalObject, type HouseholdScope } from "./shared.js";

/** Application boundary for the one reconciled PR20 execution input. */
export interface HouseholdProjectionCompilerRequest {
  readonly originalSourceSet?: HouseholdSourceSetAddress;
  readonly fsaCashSource?: FsaCashRunReference;
  readonly fixedIncomeSources?: readonly FixedIncomeSelection[];
  readonly retirementCashSource?: SelectedRetirementCashOriginal;
  readonly educationCashSource?: EducationCashSelection;
  readonly educationRothSource?: EducationRothSelection;
  readonly workplaceCashSource?: WorkplaceCashSource;
  readonly iraConversionSource?: IraConversionSelection;
  readonly iraContributionSource?: IraConversionSelection;
  readonly iraCloseoutSource?: IraCloseoutSelection;
  readonly benefitSources?: {
    readonly pension?: HouseholdPensionSelection["claims"];
    readonly ssa?: readonly NativeSsaMedicareOccurrence[];
    readonly ssaNonpayments?: readonly SsaOriginalPin[];
    readonly mixedMedicare?: MixedMedicareRouteConfiguration;
  };
  /** Opening balances are authored at simulationStart. Publisher evidence is observed by the run. */
  readonly openingMode?: "b1-historical-opening/v1";
  readonly forecastLawPolicy?: "projected_current_law";
  readonly tax?: HouseholdTaxCompilerRequest;
  readonly cashFlow?: CashFlowCompilerRequest;
  readonly investments?: InvestmentCompilerRequest;
  readonly liabilities?: LiabilityCompilerRequest;
  /** Required only when runtime execution discovers material contention. */
  readonly contentionPolicy?: HouseholdContentionPolicy;
}
const issuedHouseholdSalaries = new WeakMap<ModeledPayrollReference, ModeledPayrollBinding>();
registerModeledPayrollCompiler("canonical-household/v1", reference => issuedHouseholdSalaries.get(reference));
const issueHouseholdSalary = (binding: ModeledPayrollBinding): CompiledCashFlow["input"]["incomes"][number] => {
  const snapshot = immutableConfiguration(binding), key = modeledPayrollKey(snapshot);
  const reference = immutableConfiguration<ModeledPayrollReference>({ version: "modeled-payroll/v1", issuer: "canonical-household/v1", key });
  issuedHouseholdSalaries.set(reference, snapshot);
  return { ...snapshot.stream, modeledPayroll: reference };
};

export interface CompiledStandaloneAsset {
  readonly id: string;
  readonly value: Money;
}

export interface CompiledHouseholdProjection {
  readonly projectedLaw?: readonly { readonly jurisdiction: string; readonly baseYear: number; readonly baseRuleId: string; readonly from: string; readonly until: string }[];
  readonly nonInvestmentPositionIds?: readonly string[];
  readonly participants?: readonly HouseholdKernelParticipant[];
  readonly executionKernel?: CompiledHouseholdKernel;
  readonly cashFlowInput?: CompiledCashFlow["input"] | undefined;
  readonly investmentInput?: CompiledInvestments["input"] | undefined;
  readonly liabilityInput?: CompiledLiabilities["input"] | undefined;
  readonly consumerDebtSources?: readonly ConsumerDebtSourceBinding[];
  readonly reconciledOpeningState: CompiledCashFlow["openingState"];
  readonly reconciledPrimitiveState: CompiledInvestments["primitiveState"];
  readonly standaloneAssets: readonly CompiledStandaloneAsset[];
  readonly scenarioIdentity: string;
  readonly executionMonths: number;
  readonly contentionPolicy?: HouseholdContentionPolicy | undefined;
  readonly diagnostics: readonly CapabilityDiagnostic[];
  /** Binding names are part of the household scenario contract, never request-order slots. */
  readonly scenarioBindings: Readonly<{
    readonly cashFlow?: CashFlowScenarioBindings;
    readonly investments?: CompiledInvestments["scenarioBindings"];
    readonly liabilities?: CompiledLiabilities["scenarioBindings"];
  }>;
}

const invalid = <T>(code: string, message: string): CompileResult<T> => ({ status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code, message, entityType: "household_projection" }]) });
const unsupported = <T>(diagnostics: readonly CapabilityDiagnostic[]): CompileResult<T> => ({ status: "unsupported", diagnostics: Object.freeze([...diagnostics]) });

/** Reuse the participating compilers' opening authority before requesting a
 * health publisher. A selected health inventory cannot certify debt or
 * positions at a retrospective opening. Cash-only replay remains available. */
export function selectedHealthOpeningFailure(model: PortableModelEnvelope, request: HouseholdProjectionCompilerRequest):
  Exclude<CompileResult<never>, { status: "compiled" }> | undefined {
  if (request.fsaCashSource === undefined) return undefined;
  if (request.openingMode === "b1-historical-opening/v1") return {
    status: "invalid_model", diagnostics: [{ severity: "error", code: "B1_HISTORICAL_SCOPE_INVALID",
      entityType: "household_projection", message: "B1 historical mode cannot include a selected health or FSA source." }],
  };
  const diagnostics: CapabilityDiagnostic[] = [];
  const investments = request.investments;
  if (investments?.asOf !== undefined && investments.asOf !== investments.simulationStart) {
    const result = compileInvestments(model, investments);
    if (result.status === "invalid_model") return result;
    if (result.status === "unsupported") diagnostics.push(...result.diagnostics);
  }
  const liabilities = request.liabilities;
  if (liabilities?.asOf !== undefined && liabilities.asOf !== liabilities.simulationStart) {
    const result = compileLiabilities(model, liabilities);
    if (result.status === "invalid_model") return result;
    diagnostics.push(...(result.status === "unsupported" ? result.diagnostics : result.value.capabilityDiagnostics));
  }
  return diagnostics.length ? { status: "unsupported", diagnostics } : undefined;
}

const domainDiagnostic = (domain: string): CapabilityDiagnostic => capability("HOUSEHOLD_DOMAIN_REQUEST_REQUIRED", `The in-scope ${domain} domain has authored economics but no execution configuration was supplied.`, "household_projection", "Household", undefined, domain);
// Account is always authoritative, including when legacy owner data is retained.
const ownerFact = (model: PortableModelEnvelope, object: CanonicalObject, type: string) =>
  type === "Investment"
    ? objects(model, "Account").find(account => canonicalId(account, "account_id") === canonicalId(object, "account_id"))?.owner_id
    : object.owner_id;
const validateLegacyInvestmentOwner = (model: PortableModelEnvelope, object: CanonicalObject, scope: HouseholdScope, id: string): CompileResult<true> => {
  if (object.owner_id != null) {
    const legacy = resolveOwnerScope(model, object.owner_id, scope, "Investment", id);
    if (legacy.status !== "compiled") return legacy;
    const accountOwner = ownerFact(model, object, "Investment");
    if (typeof accountOwner === "string" && (object.owner_id as string).toLowerCase() !== accountOwner.toLowerCase())
      return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "INVESTMENT_LEGACY_OWNER_CONFLICT", message: `Investment ${id} legacy owner_id conflicts with its Account owner. Remove or correct the legacy owner data.`, entityType: "Investment", entityId: id, fieldPath: "owner_id" }]) };
  }
  return { status: "compiled", value: true, diagnostics: Object.freeze([]) };
};
const activeOwner = (model: PortableModelEnvelope, object: CanonicalObject, scope: HouseholdScope, type: string, id: string): boolean => {
  const result = resolveOwnerScope(model, ownerFact(model, object, type), scope, type, id);
  return result.status === "compiled" && result.value === "in_scope";
};

const compileStandaloneAssets = (model: PortableModelEnvelope, baseCurrency: string, simulationStart: string, simulationEnd: string): CompileResult<readonly CompiledStandaloneAsset[]> => {
  const preflight = preflightCanonicalCollections(model, ["Household", "Person", "Account", "Asset", "Investment", "PrimitiveInstance"]);
  if (preflight.status !== "compiled") return preflight;
  const scopeResult = resolveHouseholdScope(model);
  if (scopeResult.status !== "compiled") return scopeResult;
  for (const type of ["Investment", "Asset"] as const) for (const item of objects(model, type)) {
    const id = canonicalId(item, `${type.toLowerCase()}_id`);
    if (id === undefined) continue;
    if (type === "Investment") {
      const legacy = validateLegacyInvestmentOwner(model, item, scopeResult.value, id);
      if (legacy.status !== "compiled") return legacy;
    }
    const owner = resolveOwnerScope(model, ownerFact(model, item, type), scopeResult.value, type, id);
    if (owner.status !== "compiled") return owner;
  }
  let currency: Currency;
  try { currency = Currency.of(baseCurrency); } catch (error) { return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "BASE_CURRENCY_INVALID", message: error instanceof Error ? error.message : "Base currency is invalid.", entityType: "household_projection" }]) }; }
  const start = utcDate(simulationStart); const end = utcDate(simulationEnd);
  if (!start || !end || start >= end) return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "HOUSEHOLD_HORIZON_INVALID", message: "Household asset compilation requires an increasing date-only horizon.", entityType: "household_projection" }]) };
  const diagnostics: CapabilityDiagnostic[] = [];
  const accounts = new Set(objects(model, "Account").map((item) => canonicalId(item, "account_id")).filter((id): id is string => id !== undefined));
  const linked = new Set<string>();
  for (const investment of objects(model, "Investment")) {
    const id = canonicalId(investment, "investment_id"); if (!id) continue;
    if (!activeOwner(model, investment, scopeResult.value, "Investment", id)) continue;
    const assetId = canonicalId(investment, "asset_id"); if (assetId) linked.add(assetId);
  }
  const result: CompiledStandaloneAsset[] = [];
  for (const asset of objects(model, "Asset")) {
    const id = canonicalId(asset, "asset_id"); if (!id) continue;
    if (!activeOwner(model, asset, scopeResult.value, "Asset", id)) continue;
    if (linked.has(id)) continue;
    const accountId = canonicalId(asset, "account_id");
    if (asset.account_id !== undefined && asset.account_id !== null && (!accountId || !accounts.has(accountId))) return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "ASSET_ACCOUNT_REFERENCE_INVALID", message: `Asset ${id} account_id does not resolve to an Account.`, entityType: "Asset", entityId: id, fieldPath: "account_id" }]) };
    if (accountId) {
      const account = objects(model, "Account").find((item) => canonicalId(item, "account_id") === accountId)!;
      const accountOwner = resolveOwnerScope(model, account.owner_id, scopeResult.value, "Account", accountId);
      if (accountOwner.status !== "compiled") return accountOwner;
      if (accountOwner.value !== "in_scope") return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "ASSET_ACCOUNT_SCOPE_INVALID", message: `Asset ${id} references an Account outside the selected Household.`, entityType: "Asset", entityId: id, fieldPath: "account_id" }]) };
      diagnostics.push(capability("ASSET_ACCOUNT_OVERLAP_AMBIGUOUS", `Asset ${id} may overlap an Account economic resource.`, "household_projection", "Asset", id)); continue;
    }
    if (!ASSET_TYPES.includes(asset.asset_type as never)) return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "ASSET_TYPE_INVALID", message: `Asset ${id} asset_type is not canonical.`, entityType: "Asset", entityId: id, fieldPath: "asset_type" }]) };
    const acquired = asset.acquisition_date == null ? undefined : utcDate(asset.acquisition_date);
    const sold = asset.sale_date == null ? undefined : utcDate(asset.sale_date);
    if ((asset.acquisition_date != null && !acquired) || (asset.sale_date != null && !sold)) return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "DATE_INVALID", message: `Asset ${id} has an invalid acquisition or sale date.`, entityType: "Asset", entityId: id }]) };
    if (acquired !== undefined && sold !== undefined && sold < acquired) return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "ASSET_TEMPORAL_INTERVAL_INVALID", message: `Asset ${id} sale_date cannot precede acquisition_date.`, entityType: "Asset", entityId: id }]) };
    if (acquired !== undefined && acquired >= end) continue;
    if (acquired !== undefined && acquired >= start) { diagnostics.push(capability("ASSET_FUTURE_ACQUISITION_UNSUPPORTED", `Asset ${id} requires unsupported acquisition semantics inside the forecast boundary.`, "household_projection", "Asset", id, "acquisition_date")); continue; }
    if (sold !== undefined && sold > start && sold < end) { diagnostics.push(capability("ASSET_HORIZON_SALE_UNSUPPORTED", `Asset ${id} is disposed during the forecast horizon and its proceeds/accounting are unsupported.`, "household_projection", "Asset", id, "sale_date")); continue; }
    if (sold !== undefined && sold <= start) continue;
    if (!ASSET_VALUATION_METHODS.includes(asset.valuation_method as never) || asset.valuation_method !== "cost") { diagnostics.push(capability("ASSET_VALUATION_UNSUPPORTED", `Asset ${id} does not use the supported static cost valuation.`, "household_projection", "Asset", id, "valuation_method")); continue; }
    for (const field of ["appreciation_model_id", "depreciation_model_id"] as const) if (asset[field] != null) { if (typeof asset[field] !== "string" || !UUID.test(asset[field])) return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "ASSET_MODEL_REFERENCE_INVALID", message: `Asset ${id} ${field} must be a UUID.`, entityType: "Asset", entityId: id, fieldPath: field }]) }; diagnostics.push(capability("ASSET_VALUATION_UNSUPPORTED", `Asset ${id} has authored valuation behavior.`, "household_projection", "Asset", id, field)); }
    if (asset.appreciation_model_id != null || asset.depreciation_model_id != null) continue;
    if (asset.asset_type === "cash") { diagnostics.push(capability("ASSET_ACCOUNT_OVERLAP_AMBIGUOUS", `Asset ${id} may overlap cash held in an Account.`, "household_projection", "Asset", id)); continue; }
    const raw = asset.acquisition_cost;
    if (typeof raw !== "string" || !EXACT_DECIMAL.test(raw)) { diagnostics.push(capability("ASSET_COST_UNAVAILABLE", `Asset ${id} lacks a usable exact acquisition_cost.`, "household_projection", "Asset", id, "acquisition_cost")); continue; }
    try { const value = money(raw, currency); if (value.isNegative()) return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "DOMAIN_VALUE_INVALID", message: `Asset ${id} acquisition_cost must be non-negative.`, entityType: "Asset", entityId: id, fieldPath: "acquisition_cost" }]) }; result.push(Object.freeze({ id, value })); } catch { return { status: "invalid_model", diagnostics: Object.freeze([{ severity: "error", code: "DOMAIN_VALUE_INVALID", message: `Asset ${id} acquisition_cost is invalid.`, entityType: "Asset", entityId: id, fieldPath: "acquisition_cost" }]) }; }
  }
  return diagnostics.length ? unsupported(diagnostics) : { status: "compiled", value: Object.freeze(result), diagnostics: Object.freeze([]) };
};

/**
 * Compiles participating slices independently only up to their executable
 * inputs, then reconciles their partial state. It deliberately does not run or
 * aggregate a vertical slice.
 */
const compileHouseholdProjectionInternal = (model: PortableModelEnvelope, request: HouseholdProjectionCompilerRequest, performance: PerformanceSession,
  selectedFsaRun?: SelectedFsaRunBinding): CompileResult<CompiledHouseholdProjection> => {
  const stage = performance.measure("compile.model_and_slices", (): CompileResult<CompiledHouseholdProjection> | (() => CompileResult<CompiledHouseholdProjection>) => {
  if (request.originalSourceSet !== undefined)
    return unsupported([capability("HOUSEHOLD_SOURCE_RUN_REQUIRED", "Published household sources require an independently resolved forecast run.", "household_projection")]);
  const policyValidation = buildHouseholdScheduledPlan([], request.contentionPolicy);
  if (policyValidation.status === "invalid_model") return policyValidation;
  const scope = resolveHouseholdScope(model);
  if (scope.status !== "compiled") return scope;
  const openingFailure = selectedHealthOpeningFailure(model, request);
  if (openingFailure !== undefined) return openingFailure;
  if (request.fsaCashSource !== undefined && request.fsaCashSource.version !== "fsa-cash-run-reference/v1" && selectedFsaRun === undefined)
    return unsupported([capability("FSA_SELECTED_RUN_REQUIRED", "The selected FSA election inventory requires actual run qualification.",
      "household_projection")]);
  const healthMembers = selectedFsaRunMembers(model, request.fsaCashSource, selectedFsaRun);
  const fixedIncomeSelections = request.fixedIncomeSources ?? [];
  const fixedIncomeMembers = fixedIncomeSelections.map(selection => selection.binding.identity.personId);
  const fixedIncomeHoldings = new Map(fixedIncomeSelections.map(selection => [selection.binding.identity.holdingId, selection.family]));
  if (fixedIncomeSelections.some(selection => {
    const identity = selection.binding.identity;
    const holding = objects(model, "Investment").find(item => canonicalId(item, "investment_id") === identity.holdingId);
    return identity.householdId !== scope.value.householdId || !scope.value.memberIds.includes(identity.personId) ||
      !holding || holding.account_id !== identity.wrapperId || holding.instrument_subtype !== selection.family;
  })) return invalid("FIXED_INCOME_MODEL_IDENTITY_MISMATCH", "Selected fixed-income originals must address canonical household members and owned Investments.");
  const benefitMembers = [...(request.benefitSources?.pension ?? []).flatMap(({ claim }) =>
    [claim.identity.participantPersonId, ...(claim.identity.beneficiaryId === null ? [] : [claim.identity.beneficiaryId])]),
    ...(request.benefitSources?.ssa ?? []).map(row => row.personId),
    ...(request.benefitSources?.ssaNonpayments ?? []).map(row => row.recipientPersonId),
    ...(request.benefitSources?.mixedMedicare?.descriptors ?? []).flatMap(row => [...row.ssa.map(event => event.personId), ...row.bank.map(event => event.personId)])];
  if (benefitMembers.some(member => !scope.value.memberIds.includes(member)))
    return invalid("BENEFIT_MEMBER_MISMATCH", "Selected benefit sources must address canonical household members.");
  if (request.benefitSources !== undefined && (benefitMembers.length === 0 && !request.benefitSources.mixedMedicare?.descriptors.length ||
      (request.benefitSources.ssaNonpayments ?? []).some(pin => pin.householdId !== scope.value.householdId) ||
      (request.benefitSources.mixedMedicare?.descriptors ?? []).some(month => month.reference.query.householdId !== scope.value.householdId)))
    return invalid("BENEFIT_HOUSEHOLD_MISMATCH", "Selected benefits require independently addressed sources for the canonical household.");
  const healthParticipant = selectedFsaRunParticipant(selectedFsaRun);
  const educationRoth = request.educationRothSource?.binding.identity;
  const education = [request.educationCashSource?.identity, educationRoth].filter(identity => identity !== undefined);
  const educationMembers = education.flatMap(identity => [identity.ownerId, identity.beneficiaryId]);
  let workplace: ReturnType<typeof workplaceCashSelections>;
  try { workplace = workplaceCashSelections(request.workplaceCashSource); }
  catch { return invalid("WORKPLACE_CASH_INVALID_SELECTION", "Workplace deposits require a bounded set of distinct dated original selections."); }
  const conversion = request.iraConversionSource;
  const regularIra = request.iraContributionSource;
  const closeout = request.iraCloseoutSource;
  if (conversion?.movement === "nondeductible_regular_contribution" ||
      (regularIra !== undefined && regularIra.movement !== "nondeductible_regular_contribution"))
    return invalid("IRA_MOVEMENT_SELECTION_MISMATCH", "A nondeductible regular contribution requires its own selection, separate from the conversion or rollover.");
  const lifecycleMembers = [...educationMembers, ...workplace.map(selection => selection.personId),
    ...(conversion === undefined ? [] : [conversion.personId]), ...(regularIra === undefined ? [] : [regularIra.personId]),
    ...(closeout === undefined ? [] : [closeout.personId]),
    ...(request.retirementCashSource === undefined ? [] : [request.retirementCashSource.personId])];
  const educationAccounts = education.flatMap(identity => [identity.planAccountId, identity.sourceAccountId]
    .map(accountId => ({ ownerId: identity.ownerId, accountId, accountType: "529" as const })));
  const closeoutAccounts = closeout === undefined ? [] : iraCloseoutModelAccounts(model, closeout).flatMap(({ account, type, isLaterOpening }) => {
    const accountId = canonicalId(account, "account_id");
    return accountId === undefined || isLaterOpening ? [] :
      [{ ownerId: closeout.personId, accountId, accountType: type, iraCloseoutInventory: true as const }];
  });
  const selectedCash = hasSelectedLifecycleSource(request);
  if (objects(model, "ForecastSchedule").some(row => row.goal === "draw" ? selectedCash :
      row.goal === "premium" && request.fsaCashSource !== undefined))
    return invalid("FORECAST_SCHEDULE_CONFLICT", "Remove the overlapping cash estimate or clear the published selection before forecasting. Retirement and health estimates cannot also use provider payments.");
  for (const type of ["Income", "Expense", "Investment", "Liability"] as const) for (const item of objects(model, type)) {
    const id = canonicalId(item, `${type.toLowerCase()}_id`);
    if (id === undefined) continue;
    if (type === "Investment") {
      const legacy = validateLegacyInvestmentOwner(model, item, scope.value, id);
      if (legacy.status !== "compiled") return legacy;
    }
    const owner = resolveOwnerScope(model, ownerFact(model, item, type), scope.value, type, id);
    if (owner.status !== "compiled") return owner;
  }
  let spouseHsaScope = false;
  try { spouseHsaScope = supportsD1SpouseHsaScope(model, scope.value.memberIds); } catch (error) { return unsupported([capability("PAYROLL_CONTRIBUTION_UNSUPPORTED", error instanceof Error ? error.message : "Unsupported payroll policy", "household_projection")]); }
  // A cash withdrawal can cover a secondary member. Check that member after
  // the investment compiler validates the account opening and execution owner.
  if (scope.value.memberIds.length !== 1 && !spouseHsaScope && (request.liabilities?.consumerDebtSources?.length ?? 0) === 0 &&
      request.benefitSources?.mixedMedicare === undefined && request.retirementCashSource === undefined &&
      !scope.value.memberIds.every(member => healthMembers.includes(member) || benefitMembers.includes(member) || fixedIncomeMembers.includes(member) || lifecycleMembers.includes(member)))
    return unsupported([capability("HOUSEHOLD_MULTI_MEMBER_UNSUPPORTED", "Multiple members require the supported spouse-family HSA contract or independently selected member source scope.", "household_projection", "Household", scope.value.householdId, "members")]);
  const firstBoundary = request.investments ?? request.liabilities ?? request.cashFlow;
  if (firstBoundary === undefined) return invalid("HOUSEHOLD_PROJECTION_EMPTY", "A household projection requires at least one execution boundary.");
  const inScope = (type: "Income" | "Expense" | "Investment" | "Liability") => objects(model, type).some((item) => { const id = canonicalId(item, `${type.toLowerCase()}_id`); return id !== undefined && activeOwner(model, item, scope.value, type, id); });
  // Documentary pension payments may all be known after an earlier authored
  // cash opening. An empty investment or liability domain must not require
  // rolling today's values backward in that cash-only replay.
  if (request.benefitSources !== undefined && firstBoundary.asOf !== undefined && firstBoundary.asOf > firstBoundary.simulationStart &&
      !inScope("Investment") && !inScope("Liability") && !hasDomainMechanics(model)) {
    const cashAccounts = objects(model, "Account").filter(row => ["cash", "checking", "savings"].includes(String(row.account_type)) &&
      canonicalId(row, "account_id") !== undefined && activeOwner(model, row, scope.value, "Account", canonicalId(row, "account_id")!));
    if (!cashAccounts.length || cashAccounts.some(row => row.opening_date !== firstBoundary.simulationStart) ||
        objects(model, "Asset").some(row => row.owner_id === scope.value.householdId || scope.value.memberIds.includes(String(row.owner_id))))
      return invalid("BENEFIT_OPENING_BOUNDARY_UNSUPPORTED", "Historical benefit payments require an explicitly dated cash opening and no unobserved asset roll-back.");
    const { investments: _investments, liabilities: _liabilities, ...cashRequest } = request;
    request = cashRequest;
  }
  if (request.openingMode !== undefined && (request.openingMode !== "b1-historical-opening/v1" ||
      [request.cashFlow, request.investments, request.liabilities].some(boundary =>
        boundary !== undefined && boundary.asOf !== firstBoundary.simulationStart)))
    return invalid("B1_HISTORICAL_OPENING_INVALID", "Every compiler must use the authored simulation opening as its asOf in B1 historical mode.");
  if (request.openingMode === "b1-historical-opening/v1" && (
      inScope("Income") || inScope("Expense") || inScope("Investment") || hasDomainMechanics(model) ||
      request.tax !== undefined || request.forecastLawPolicy !== undefined ||
      request.fsaCashSource !== undefined || request.benefitSources !== undefined || selectedCash || fixedIncomeSelections.length > 0 ||
      request.cashFlow?.retirementBindings?.length || request.investments?.transferInstructions?.length ||
      request.investments?.purchaseInstructions?.length || objects(model, "Event").some(row => row.enabled === true) ||
      objects(model, "Asset").some(row => {
        const id = canonicalId(row, "asset_id");
        return id !== undefined && activeOwner(model, row, scope.value, "Asset", id);
      })))
    return invalid("B1_HISTORICAL_SCOPE_INVALID", "B1 historical mode requires debt and associated opening cash without modeled household operations.");
  const required: readonly [keyof HouseholdProjectionCompilerRequest, string, boolean][] = [
    ["cashFlow", "cash flow", inScope("Income") || inScope("Expense") || request.retirementCashSource !== undefined || request.educationCashSource !== undefined || workplace.some(selection => selection.payroll !== undefined) || regularIra !== undefined],
    ["investments", "investments", inScope("Investment") || selectedCash],
    ["liabilities", "liabilities", inScope("Liability")]];
  const missing = required.filter(([key, , applicable]) => applicable && request[key] === undefined).map(([, domain]) => domainDiagnostic(domain));
  if (missing.length) return unsupported(missing);
  const results = [
    request.cashFlow === undefined ? undefined : compileHouseholdCashFlow(model, request.cashFlow),
    request.investments === undefined ? undefined : compileInvestments(model, { ...request.investments,
      fixedIncomeHoldings: [...fixedIncomeHoldings].map(([holdingId, family]) => ({ holdingId, family })) }, request.retirementCashSource,
      [...educationAccounts, ...closeoutAccounts, ...(educationRoth === undefined ? [] : [{ ownerId: educationRoth.beneficiaryId,
        accountId: educationRoth.destinationAccountId, accountType: "roth_ira" as const }]),
        ...workplace.map(selection => ({ ownerId: selection.personId, accountId: selection.destinationAccountId,
          accountType: workplaceAccountTypes[selection.family], originalRetirement: true as const })),
        ...(conversion === undefined ? [] : [{ ownerId: conversion.personId, accountId: conversion.sourceAccountId, accountType: conversion.sourceFamily },
          { ownerId: conversion.personId, accountId: conversion.destinationAccountId, accountType: conversion.movement === "direct_traditional_rollover" ? "traditional_ira" : "roth_ira" }]),
        ...(regularIra === undefined ? [] : [{ ownerId: regularIra.personId, accountId: regularIra.destinationAccountId, accountType: "traditional_ira" }])],
      !selectedCash && !request.openingMode && !request.benefitSources && !request.fsaCashSource &&
        !fixedIncomeSelections.length && !request.liabilities?.consumerDebtSources?.length),
    request.liabilities === undefined ? undefined : compileLiabilities(model, request.liabilities, request.openingMode === "b1-historical-opening/v1"),
  ] as const;
  const bad = results.find((result) => result?.status === "invalid_model");
  if (bad?.status === "invalid_model") return bad;
  const unavailable = results.filter((result): result is Extract<typeof result, { readonly status: "unsupported" }> => result?.status === "unsupported");
  if (unavailable.length) return unsupported(unavailable.flatMap((result) => result.diagnostics));
  const [cash, investments, liabilities] = results as readonly [Extract<typeof results[0], { readonly status: "compiled" }> | undefined, Extract<typeof results[1], { readonly status: "compiled" }> | undefined, Extract<typeof results[2], { readonly status: "compiled" }> | undefined];
  if (cash === undefined && investments === undefined && liabilities === undefined) return invalid("HOUSEHOLD_PROJECTION_EMPTY", "A household projection requires at least one participating domain.");
  const compiled = [cash?.value, investments?.value, liabilities?.value].filter((value): value is CompiledCashFlow | CompiledInvestments | CompiledLiabilities => value !== undefined);
  const scenarios = new Set(compiled.map((value) => value.scenarioIdentity));
  const horizons = new Set(compiled.map((value) => value.executionMonths));
  const currencies = new Set(compiled.map((value) => value.input.baseCurrency.code));
  const households = new Set(compiled.map((value) => String(value.input.householdId)));
  const owners = new Set(compiled.map((value) => String(value.input.ownerId)));
  if (scope.value.memberIds.length !== 1 && !spouseHsaScope && request.benefitSources?.mixedMedicare === undefined) {
    const scenario = compiled[0]!.scenarioIdentity;
    const participants = new Set([...healthMembers, ...benefitMembers, ...fixedIncomeMembers, ...lifecycleMembers, ...(liabilities?.value.consumerDebtSources ?? []).filter(binding => binding.scenarioId === scenario)
      .map(binding => binding.personId)]);
    const owner = String(compiled[0]!.input.ownerId);
    if (scope.value.memberIds.some(member => member !== owner && !participants.has(member)))
      return unsupported([capability("HOUSEHOLD_MULTI_MEMBER_UNSUPPORTED", "Additional household members need an independently selected source binding or the supported spouse-family HSA contract.",
        "household_projection", "Household", scope.value.householdId, "members")]);
  }
  const requests = [request.cashFlow, request.investments, request.liabilities].filter((value): value is CashFlowCompilerRequest | InvestmentCompilerRequest | LiabilityCompilerRequest => value !== undefined);
  const starts = new Set(requests.map((value) => value.simulationStart));
  const ends = new Set(requests.map((value) => value.simulationEnd));
  const asOfs = new Set(requests.flatMap((value) => "asOf" in value && value.asOf !== undefined ? [value.asOf] : []));
  if (liabilities?.value.capabilityDiagnostics.length || false) return unsupported(liabilities.value.capabilityDiagnostics);
  if (scenarios.size !== 1 || horizons.size !== 1 || currencies.size !== 1 || households.size !== 1 || owners.size !== 1 || starts.size !== 1 || ends.size !== 1 || asOfs.size > 1) return invalid("HOUSEHOLD_COMPILER_DISAGREEMENT", "Participating compilers must agree on Household, execution owner, currency, scenario, as-of boundary, and exact horizon.");
  const standalone = compileStandaloneAssets(model, firstBoundary.baseCurrency, firstBoundary.simulationStart, firstBoundary.simulationEnd);
  if (standalone.status !== "compiled") return standalone;
  if (request.openingMode === "b1-historical-opening/v1" && (standalone.value.length > 0 ||
      !liabilities?.value.consumerDebtSources?.some(source =>
        source.scenarioId === liabilities.value.scenarioIdentity && liabilities.value.openingState.liabilities[source.liabilityId] !== undefined)))
    return invalid("B1_HISTORICAL_SCOPE_INVALID", "B1 historical mode requires independently addressed B1 liabilities and associated opening cash.");
  const tax = compileHouseholdTax(model, { ...request.tax, asOf: firstBoundary.asOf ?? firstBoundary.simulationStart,
    ...(request.benefitSources === undefined && fixedIncomeSelections.length === 0 && !selectedCash ? {} : { benefitSources: true as const }),
    simulationStart: firstBoundary.simulationStart, simulationEnd: firstBoundary.simulationEnd,
    ...(request.forecastLawPolicy === "projected_current_law" ? { projectedCurrentLawThrough: firstBoundary.simulationEnd } : {}) });
  if (tax.status !== "compiled") return tax;
  const annualPolicy = (policy: ContributionPolicy) => request.forecastLawPolicy === undefined
    ? withAnnualFilingStatus(model, policy, firstBoundary.asOf ?? firstBoundary.simulationStart)
    : withContributionYearSchedule(model, policy, firstBoundary.simulationStart, firstBoundary.simulationEnd, firstBoundary.asOf ?? firstBoundary.simulationStart);
  const taxLocations = [...tax.value.incomes.flatMap(income => [...income.residence, ...income.work]),
    ...objects(model, "Person").filter(person => scope.value.memberIds.includes(canonicalId(person, "person_id") ?? "")).flatMap(person => (person.residence_jurisdiction_periods ?? []) as readonly CanonicalObject[])];
  const taxJurisdictions = new Set(taxLocations.flatMap(taxLocation => [String(taxLocation.state_jurisdiction).replace(/^US-/, "US:"), String(taxLocation.local_jurisdiction ?? "")]));
  // Exclude B2 holdings from the legacy writer while qualifying FSA and
  // validating authored operations against the complete canonical model.
  const selectedFixedIncome = new Set(fixedIncomeHoldings.keys());
  const domains = hasDomainMechanics(model, selectedFsaRun, selectedFixedIncome) ? compileDomainMechanics(model, {
    baseCurrency: firstBoundary.baseCurrency, asOf: firstBoundary.asOf ?? firstBoundary.simulationStart,
    simulationStart: firstBoundary.simulationStart, simulationEnd: firstBoundary.simulationEnd,
    executionOwnerId: String(compiled[0]!.input.ownerId), ...(firstBoundary.scenarioId === undefined ? {} : { scenarioId: firstBoundary.scenarioId }),
  }, selectedFsaRun, selectedFixedIncome) : undefined;
  if (domains !== undefined && domains.status !== "compiled") return domains;
  const mortgages = compileMortgageLifecycle(model, liabilities?.value.input, compiled[0]!.scenarioIdentity, firstBoundary.simulationStart, firstBoundary.simulationEnd);
  if (mortgages.status !== "compiled") return mortgages;
  return () => {
  const opening = performance.measure("compile.opening_reconciliation", () => reconcileHouseholdOpeningState([...compiled.map((value) => value.openingState), ...(domains?.status === "compiled" ? [domains.value.openingState] : [])]));
  if (opening.status === "invalid_model") return opening;
  const primitive = performance.measure("compile.opening_reconciliation", () => reconcileHouseholdPrimitiveState(compiled.map((value) => "primitiveState" in value ? value.primitiveState : undefined)));
  if (primitive.status === "invalid_model") return primitive;
  const bindings = Object.freeze({
    ...(cash === undefined ? {} : { cashFlow: cash.value.scenarioBindings }),
    ...(investments === undefined ? {} : { investments: investments.value.scenarioBindings }),
    ...(liabilities === undefined ? {} : { liabilities: liabilities.value.scenarioBindings }),
  });
  const salarySourceFingerprint = cash?.value.input.incomes.some(income => income.modeledPayroll !== undefined)
    ? modeledPayrollKey({ model, request }) : undefined;
  const value: CompiledHouseholdProjection = Object.freeze({
    ...(request.forecastLawPolicy === undefined ? {} : { projectedLaw: tax.value.catalog.flatMap(rule => rule.provenance.type === "projected_current_law" && (Object.values(tax.value.filingStatuses ?? {}).some(fact => fact.status === "known" && fact.value === rule.filingStatus && `${fact.taxYear}-01-01` < rule.effectiveUntil && `${Number(fact.taxYear) + 1}-01-01` > rule.effectiveFrom) || rule.filingStatus === "all") && (rule.jurisdiction === "US:FEDERAL" || taxJurisdictions.has(rule.jurisdiction) || taxJurisdictions.has(rule.jurisdiction.replace(/:(WAGE|OPT)$/, ""))) ? [{ jurisdiction: rule.jurisdiction, baseYear: rule.provenance.baseYear, baseRuleId: String(rule.provenance.baseRuleId), from: rule.effectiveFrom, until: rule.effectiveUntil }] : []) }),
    nonInvestmentPositionIds: taxCreditPositionIds(tax.value, firstBoundary.simulationEnd),
    participants: Object.freeze([createHouseholdTaxParticipant({ ...tax.value, simulationStart: instant(`${firstBoundary.simulationStart}T00:00:00.000Z`),
      domainOperations: domains?.status === "compiled" ? domains.value.input.operations.map(item => ({ id: item.id, at: instant(item.at) })).sort((a, b) => a.id.localeCompare(b.id)) : [] }),
      ...(domains?.status === "compiled" ? [domains.value.participant] : []),
      ...(mortgages.value ? [mortgages.value] : []),
      ...(healthParticipant === undefined ? [] : [healthParticipant]),
      ...(durablePayrollAllocations(model).some(item => item.events.length > 0) ? [createWorkplaceEventParticipant(durablePayrollAllocations(model).flatMap(item => item.events))] : [])]),
    ...(cash === undefined ? {} : { cashFlowInput: { ...cash.value.input, incomes: cash.value.input.incomes.map(income => {
      const reconstructed = { ...income,
      ...(income.payrollWithholding === undefined ? {} : { payrollTaxCreditAccountId: tax.value.refundAccountId ?? tax.value.fundingPolicy?.orderedSources[0]?.accountId ?? income.payrollTaxCreditAccountId ?? cash.value.input.cashAccountId }),
      ...(income.payrollContributions === undefined ? {} : { payrollContributions: income.payrollContributions.map(allocation => ({ ...allocation, policy: annualPolicy(allocation.policy) })) }) };
      const binding = readModeledIncomeBinding(income.modeledPayroll);
      if (binding === undefined) return reconstructed;
      const bank = opening.value.accounts[income.depositAccountId]!;
      return issueHouseholdSalary({ ...binding, stream: withoutModeledPayroll(reconstructed), householdId: cash.value.input.householdId,
        bank: { id: bank.id, ownerId: bank.ownerId, kind: bank.kind }, start: instant(`${firstBoundary.simulationStart}T00:00:00.000Z`),
        end: instant(`${firstBoundary.simulationEnd}T00:00:00.000Z`), asOf: instant(`${firstBoundary.asOf ?? firstBoundary.simulationStart}T00:00:00.000Z`),
        scenarioId: cash.value.scenarioIdentity, sourceFingerprint: salarySourceFingerprint! });
    }) } }),
    ...(investments === undefined ? {} : { investmentInput: { ...investments.value.input, purchases: investments.value.input.purchases.map(purchase => ({ ...purchase, ...(purchase.contribution === undefined ? {} : { contribution: annualPolicy(purchase.contribution) }) })) } }),
    ...(liabilities === undefined ? {} : { liabilityInput: liabilities.value.input }),
    ...(liabilities?.value.consumerDebtSources === undefined ? {} : { consumerDebtSources: liabilities.value.consumerDebtSources }),
    reconciledOpeningState: opening.value,
    reconciledPrimitiveState: primitive.value,
    standaloneAssets: Object.freeze([...standalone.value]),
    scenarioIdentity: compiled[0]!.scenarioIdentity,
    executionMonths: compiled[0]!.executionMonths,
    ...(request.contentionPolicy === undefined ? {} : { contentionPolicy: Object.freeze({ ...request.contentionPolicy, rules: Object.freeze([...request.contentionPolicy.rules].sort((a, b) => canonicalSerialize(a).localeCompare(canonicalSerialize(b)))) }) }),
    diagnostics: Object.freeze(liabilities?.value.capabilityDiagnostics ?? []),
    scenarioBindings: bindings,
  });
  const executionKernel = performance.measure("compile.household_invariants", () =>
    compileHouseholdKernel(value, instant(`${firstBoundary.simulationStart}T00:00:00.000Z`)));
  return { status: "compiled", diagnostics: Object.freeze([]), value: Object.freeze({
    ...value, ...executionKernel.executable,
    // Keep the application-only standalone asset identities and binding type.
    standaloneAssets: executionKernel.executable.standaloneAssets as readonly CompiledStandaloneAsset[],
    scenarioBindings: executionKernel.executable.scenarioBindings as CompiledHouseholdProjection["scenarioBindings"], executionKernel,
  }) };
  };
  });
  return typeof stage === "function" ? stage() : stage;
};

export const compileHouseholdProjection = (
  model: PortableModelEnvelope,
  request: HouseholdProjectionCompilerRequest,
  observer?: PerformanceObserver,
  selectedFsaRun?: SelectedFsaRunBinding,
): CompileResult<CompiledHouseholdProjection> => {
  const performance = createPerformanceSession(observer);
  try {
    return compileHouseholdProjectionInternal(model, request, performance, selectedFsaRun);
  } finally {
    performance.finish();
  }
};
