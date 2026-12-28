import { ValidationError } from "../diagnostics/index.js";
import type { PortableModelEnvelope } from "../model/modelVersion.js";
import { prepareMedicareRouteMonthDescriptor, readMedicareRouteRunScope,
  type MedicareRouteNativeMonthInput } from "../simulation/d2/integration/medicareRoutes/index.js";
import { modeledPayrollKey } from "../simulation/d2/integration/householdWages/modeledPayroll.js";
import { immutableConfiguration } from "../simulation/r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../simulation/run.js";
import type { ConsumerDebtSourceBinding } from "./compiler/b1Sources.js";
import type { HouseholdProjectionCompilerRequest } from "./compiler/householdProjection.js";
import type { LiabilityExecutionProfile } from "./compiler/liabilities.js";
import { hasSelectedLifecycleSource } from "./compiler/retirementSources.js";
import { objects, resolveHouseholdScope } from "./compiler/shared.js";
import { householdSourceSetAddress, householdSourceAddressPart } from "./householdSourceAddress.js";
import { assessRecurringRetirementHistory, type RecurringRetirementReadiness,
  type RetirementHistoryAddress } from "../simulation/d2/integration/retirementCash/history.js";

type Compiler = HouseholdProjectionCompilerRequest;
type SourcePorts = Pick<Compiler, "fsaCashSource" | "fixedIncomeSources" | "retirementCashSource" |
  "educationCashSource" | "educationRothSource" | "workplaceCashSource" | "iraConversionSource" |
  "iraContributionSource" | "iraCloseoutSource" | "openingMode" | "contentionPolicy">;

export interface HouseholdOriginalSourceSet extends SourcePorts {
  /** Opt-in request for actual recurring RMD evidence at the independent custodian. */
  readonly recurringRetirementHistory?: RetirementHistoryAddress;
  readonly benefitSources?: Omit<NonNullable<Compiler["benefitSources"]>, "mixedMedicare">;
  readonly medicareMonths?: readonly MedicareRouteNativeMonthInput[];
  readonly consumerDebtSources?: readonly ConsumerDebtSourceBinding[];
  readonly consumerLoanProfiles?: readonly LiabilityExecutionProfile[];
}

export interface HouseholdSourceSetQuery {
  readonly modelId: PortableModelEnvelope["modelId"];
  readonly modelFingerprint: string;
  readonly householdId: string;
  readonly memberIds: readonly string[];
  readonly context: RunContext;
  /** Present for a comparison alternative. The publisher must recognize the
   * exact compiled scenario, including its economic changes. */
  readonly scenarioFingerprint?: string;
}

export interface HouseholdSourceSetPublisher {
  readonly publisherId: string;
  /** Returns addresses for the exact household and run, or a named admission gap. */
  readonly select: (query: HouseholdSourceSetQuery) =>
    | { readonly status: "selected"; readonly sources: HouseholdOriginalSourceSet; readonly scenarioFingerprint?: string }
    | { readonly status: "incomplete"; readonly missing: "original" | "bank_signer" | "law" | "legal_authority" }
    | { readonly status: "unsupported"; readonly route: "legacy_heloc" | "legacy_ira" | "recurring_rmd" | "529_plan_transfer" }
    | undefined;
}

const publishers = new Map<string, HouseholdSourceSetPublisher["select"]>();

/** Called by the trusted worker/application host before accepting requests.
 * Source sets locate inputs. The independent domain publishers still qualify
 * the underlying events, ownership, revisions and complete inventories. */
export function registerHouseholdSourceSetPublisher(publisher: HouseholdSourceSetPublisher): void {
  if (!householdSourceAddressPart.test(publisher.publisherId) || publishers.has(publisher.publisherId))
    throw new Error("Invalid or duplicate household source-set publisher");
  publishers.set(publisher.publisherId, publisher.select.bind(publisher));
}

const missingSource = {
  original: "A published original or complete source inventory is missing for this household and forecast period.",
  bank_signer: "An independently authorized BANK signer is missing for the selected source set.",
  law: "The selected source set requires published tax or premium rules for this period.",
  legal_authority: "The selected source set requires legal, plan or custodian authority.",
} as const;

const unsupportedSource = {
  legacy_heloc: "This legacy HELOC publication has no supported normal household servicing and replay path.",
  legacy_ira: "This legacy IRA publication has no independently qualified normal household posting path.",
  recurring_rmd: "Recurring funded RMD satisfaction requires a publisher with authenticated history and revision control.",
  "529_plan_transfer": "This 529 plan transfer has no independently qualified normal household posting path.",
} as const;

const recurringRetirementDiagnostics: Record<RecurringRetirementReadiness["reason"], readonly [string, string]> = {
  source_unavailable: ["RETIREMENT_HISTORY_PUBLISHER_UNAVAILABLE", "The worker has no available independent retirement history publisher for this selection."],
  history_incomplete: ["RETIREMENT_HISTORY_INCOMPLETE", "The retirement publisher must supply a complete since-commencement inventory and continuous revisions."],
  scope_mismatch: ["RETIREMENT_HISTORY_SCOPE_MISMATCH", "Retirement history must match the selected household, owned account, run, scenario and cutoff."],
  source_changed: ["RETIREMENT_HISTORY_SOURCE_CHANGED", "The retirement publisher changed the selected history or authority during observation."],
  publisher_guard_unsupported: ["RETIREMENT_HISTORY_GUARD_UNSUPPORTED", "Recurring funded RMD requires a publisher-owned synchronous revision fence."],
  funded_rmd_route_unsupported: ["RETIREMENT_FUNDED_RMD_ROUTE_UNSUPPORTED", "Recurring RMD still requires independently qualified BANK funding, a canonical funded allocation and applicable legal authority."],
};
const recurringRetirementAccountTypes = new Set(["traditional_ira", "sep_ira", "simple_ira", "traditional_401k", "403b", "457b"]);

function unavailable(code: string, message: string, scope: {
  readonly requirement?: string; readonly householdId?: string; readonly accountId?: string;
  readonly personId?: string; readonly relatedIds?: readonly string[];
} = {}): never {
  throw new ValidationError({ severity: "error", code, message, entityType: "household_projection", operation: "Published source selection", ...scope });
}

export function resolveHouseholdOriginalSources(model: PortableModelEnvelope, compiler: Compiler,
  context: RunContext, scenarioFingerprint?: string): Compiler {
  if (compiler.originalSourceSet === undefined) return compiler;
  const directory = householdSourceSetAddress(compiler.originalSourceSet);
  if (!directory) return unavailable("HOUSEHOLD_SOURCE_ADDRESS_INVALID", "Enter a valid publisher ID and published run ID.");
  if (directory.runId !== context.runId) return unavailable("HOUSEHOLD_SOURCE_RUN_MISMATCH",
    "This source set is published for a different run. Use its published run ID and forecast basis.");
  const select = publishers.get(directory.publisherId);
  if (!select) return unavailable("HOUSEHOLD_SOURCE_PUBLISHER_UNAVAILABLE",
    "This forecast worker has no registered publisher for the selected household source set.");
  if (compiler.benefitSources || compiler.fsaCashSource || compiler.fixedIncomeSources?.length ||
      hasSelectedLifecycleSource(compiler) || compiler.liabilities?.consumerDebtSources?.length || compiler.openingMode)
    return unavailable("HOUSEHOLD_SOURCE_SELECTION_CONFLICT",
      "A saved source set and an explicit original selection cannot be used in the same forecast.");
  const household = resolveHouseholdScope(model);
  if (household.status === "invalid_model") throw new ValidationError(household.diagnostics);
  if (household.status !== "compiled") return unavailable("HOUSEHOLD_SOURCE_HOUSEHOLD_UNSUPPORTED",
    household.diagnostics.map(item => item.message).join("; "));
  const { householdId, memberIds } = household.value;
  const selection = select(Object.freeze({ modelId: model.modelId, modelFingerprint: modeledPayrollKey(model),
    householdId, memberIds: Object.freeze([...memberIds]), context,
    ...(scenarioFingerprint === undefined ? {} : { scenarioFingerprint }) }));
  if (scenarioFingerprint !== undefined &&
      (!selection || selection.status === "selected" && selection.scenarioFingerprint !== scenarioFingerprint))
    return unavailable("HOUSEHOLD_SOURCE_SCENARIO_UNPUBLISHED",
      "The publisher has no matching source set for this alternative, model and forecast basis. Compare plans requires a publication for each scenario on the selected run.");
  if (!selection || selection.status === "incomplete")
    return unavailable("HOUSEHOLD_SOURCE_SET_INCOMPLETE", missingSource[selection?.missing ?? "original"], { householdId, requirement: selection?.missing ?? "original" });
  if (selection.status === "unsupported")
    return unavailable("HOUSEHOLD_SOURCE_ROUTE_UNSUPPORTED", unsupportedSource[selection.route], { householdId, requirement: selection.route });

  const sources = immutableConfiguration(selection.sources);
  if (sources.recurringRetirementHistory !== undefined) {
    const address = sources.recurringRetirementHistory;
    const ownsAccount = address && objects(model, "Account").some(account => account.account_id === address.accountId &&
      account.owner_id === address.personId && account.tax_treatment === "tax_deferred" &&
      recurringRetirementAccountTypes.has(String(account.account_type)));
    const reason = address?.householdId === householdId && memberIds.includes(address.personId) && ownsAccount
      ? assessRecurringRetirementHistory(address, context).reason : "scope_mismatch";
    return unavailable(...recurringRetirementDiagnostics[reason], { householdId, requirement: reason,
      ...(address?.householdId === householdId && memberIds.includes(address.personId) && ownsAccount
        ? {personId: address.personId, accountId: address.accountId} : {}) });
  }

  const { medicareMonths, consumerDebtSources, consumerLoanProfiles, benefitSources, fsaCashSource, fixedIncomeSources,
    retirementCashSource, educationCashSource, educationRothSource, workplaceCashSource, iraConversionSource,
    iraContributionSource, iraCloseoutSource, openingMode, contentionPolicy } = sources;
  if (fsaCashSource?.version === "fsa-cash-run-reference/v1")
    return unavailable("HOUSEHOLD_SOURCE_SET_INCOMPLETE",
      "A saved health selection requires a published run inventory with complete household member coverage.", { householdId, requirement: "health_inventory" });
  let benefits: Compiler["benefitSources"] = benefitSources;
  if (medicareMonths !== undefined) {
    const published = readMedicareRouteRunScope(context);
    if (!published.reference || published.selection?.householdId !== householdId ||
        published.selection.months.length !== medicareMonths.length)
      return unavailable("HOUSEHOLD_MEDICARE_SELECTION_INCOMPLETE",
        "The Medicare publisher must provide a complete month selection for this household and forecast.");
    const descriptors = medicareMonths.map(input => prepareMedicareRouteMonthDescriptor(input).descriptor)
      .sort((a, b) => a.monthKey.localeCompare(b.monthKey));
    if (descriptors.some((row, index) => row.monthKey !== published.selection!.months[index]!.monthKey ||
        row.digest !== published.selection!.months[index]!.descriptorDigest))
      return unavailable("HOUSEHOLD_MEDICARE_SELECTION_MISMATCH",
        "The selected Medicare event addresses differ from the published month selection.");
    benefits = { ...benefitSources, mixedMedicare: { scope: published.reference, descriptors } };
  }
  const lifecycleSelected = hasSelectedLifecycleSource({ retirementCashSource, educationCashSource, educationRothSource,
    workplaceCashSource, iraConversionSource, iraContributionSource, iraCloseoutSource });
  if (!benefits && !fsaCashSource && !fixedIncomeSources?.length && !consumerDebtSources?.length && !lifecycleSelected)
    return unavailable("HOUSEHOLD_SOURCE_SET_INCOMPLETE", missingSource.original, { householdId, requirement: "original" });
  if (consumerDebtSources?.length && !compiler.liabilities)
    return unavailable("HOUSEHOLD_DEBT_SETUP_REQUIRED", "Review debt setup to use the selected lender and BANK originals.");
  const fixedDebt = new Map(consumerDebtSources?.filter(source => source.family === "auto" || source.family === "student")
    .map(source => [source.liabilityId, source.bankAccountId]));
  const conflicts = consumerLoanProfiles?.filter(profile => fixedDebt.get(profile.liabilityId) !== profile.fundingAccountId);
  if (conflicts?.length)
    return unavailable("HOUSEHOLD_SOURCE_SELECTION_CONFLICT",
      "The selected fixed-loan profiles must match independently selected debt and payment accounts.", {
        householdId, requirement: "loan_payment_account",
        relatedIds: [...new Set(conflicts.flatMap(row => [row.liabilityId,row.fundingAccountId,fixedDebt.get(row.liabilityId)]).filter((id): id is string => !!id))],
      });
  if (contentionPolicy !== undefined && compiler.contentionPolicy !== undefined &&
      canonicalSerialize(contentionPolicy) !== canonicalSerialize(compiler.contentionPolicy))
    return unavailable("HOUSEHOLD_SOURCE_SELECTION_CONFLICT",
      "The source set's cash priority conflicts with the selected forecast priority.", { householdId, requirement: "cash_priority" });

  const { originalSourceSet: _address, forecastLawPolicy, ...base } = compiler;
  // The historical B1 contract is a debt-and-opening-cash run.
  if (openingMode !== undefined && base.tax !== undefined)
    return unavailable("HOUSEHOLD_SOURCE_HISTORICAL_BASIS_UNSUPPORTED",
      "This source set requires the debt-only historical basis without a modeled tax scenario.");
  const authoredOpening = openingMode !== undefined || !!fixedIncomeSources?.length || lifecycleSelected;
  const opening = <T extends { readonly simulationStart: string }>(boundary: T) =>
    authoredOpening ? { ...boundary, asOf: boundary.simulationStart } : boundary;
  return immutableConfiguration({
    ...base,
    ...(openingMode === undefined && forecastLawPolicy !== undefined ? { forecastLawPolicy } : {}),
    ...(benefits === undefined ? {} : { benefitSources: benefits }),
    ...(fsaCashSource === undefined ? {} : { fsaCashSource }),
    ...(fixedIncomeSources === undefined ? {} : { fixedIncomeSources }),
    ...(retirementCashSource === undefined ? {} : { retirementCashSource }),
    ...(educationCashSource === undefined ? {} : { educationCashSource }),
    ...(educationRothSource === undefined ? {} : { educationRothSource }),
    ...(workplaceCashSource === undefined ? {} : { workplaceCashSource }),
    ...(iraConversionSource === undefined ? {} : { iraConversionSource }),
    ...(iraContributionSource === undefined ? {} : { iraContributionSource }),
    ...(iraCloseoutSource === undefined ? {} : { iraCloseoutSource }),
    ...(openingMode === undefined ? {} : { openingMode }),
    ...(contentionPolicy === undefined ? {} : { contentionPolicy }),
    ...(base.cashFlow === undefined ? {} : { cashFlow: opening(base.cashFlow) }),
    ...(base.investments === undefined ? {} : { investments: opening(base.investments) }),
    ...(base.liabilities === undefined ? {} : { liabilities: {
      ...opening(base.liabilities), ...(consumerDebtSources === undefined ? {} : { consumerDebtSources }),
      executionProfiles: [...base.liabilities.executionProfiles, ...(consumerLoanProfiles ?? [])],
    } }),
  });
}
