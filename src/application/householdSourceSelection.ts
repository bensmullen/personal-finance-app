import { ValidationError } from "../diagnostics/index.js";
import type { PortableModelEnvelope } from "../model/modelVersion.js";
import { prepareMedicareRouteMonthDescriptor, readMedicareRouteRunScope,
  type MedicareRouteNativeMonthInput } from "../simulation/d2/integration/medicareRoutes/index.js";
import { immutableConfiguration } from "../simulation/r3/compiledHousehold.js";
import type { RunContext } from "../simulation/run.js";
import type { ConsumerDebtSourceBinding } from "./compiler/b1Sources.js";
import type { HouseholdProjectionCompilerRequest } from "./compiler/householdProjection.js";
import { hasSelectedLifecycleSource } from "./compiler/retirementSources.js";
import { resolveHouseholdScope } from "./compiler/shared.js";

import { householdSourceSetAddress, householdSourceAddressPart } from "./householdSourceAddress.js";

type Compiler = HouseholdProjectionCompilerRequest;
type SourcePorts = Pick<Compiler, "fsaCashSource" | "fixedIncomeSources" | "retirementCashSource" |
  "educationCashSource" | "educationRothSource" | "workplaceCashSource" | "iraConversionSource" |
  "iraContributionSource" | "iraCloseoutSource" | "openingMode" | "contentionPolicy">;

export interface HouseholdOriginalSourceSet extends SourcePorts {
  readonly benefitSources?: Omit<NonNullable<Compiler["benefitSources"]>, "mixedMedicare">;
  readonly medicareMonths?: readonly MedicareRouteNativeMonthInput[];
  readonly consumerDebtSources?: readonly ConsumerDebtSourceBinding[];
}

export interface HouseholdSourceSetQuery {
  readonly selectionId: string;
  readonly model: PortableModelEnvelope;
  readonly householdId: string;
  readonly memberIds: readonly string[];
  readonly context: RunContext;
}

export interface HouseholdSourceSetPublisher {
  readonly publisherId: string;
  /** Returns addresses for the exact household and run, or a named admission gap. */
  readonly select: (query: HouseholdSourceSetQuery) =>
    | { readonly status: "selected"; readonly sources: HouseholdOriginalSourceSet }
    | { readonly status: "incomplete"; readonly missing: "original" | "bank_signer" | "law" | "legal_authority" }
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

function unavailable(code: string, message: string): never {
  throw new ValidationError({ severity: "error", code, message, entityType: "household_projection" });
}

export function resolveHouseholdOriginalSources(model: PortableModelEnvelope, compiler: Compiler,
  context: RunContext): Compiler {
  if (compiler.originalSourceSet === undefined) return compiler;
  const address = householdSourceSetAddress(compiler.originalSourceSet);
  if (!address) return unavailable("HOUSEHOLD_SOURCE_ADDRESS_INVALID", "Enter a valid publisher ID and source set ID.");
  const select = publishers.get(address.publisherId);
  if (!select) return unavailable("HOUSEHOLD_SOURCE_PUBLISHER_UNAVAILABLE",
    "This forecast worker has no registered publisher for the selected household source set.");
  if (compiler.benefitSources || compiler.fsaCashSource || compiler.fixedIncomeSources?.length ||
      hasSelectedLifecycleSource(compiler) || compiler.liabilities?.consumerDebtSources?.length || compiler.openingMode)
    return unavailable("HOUSEHOLD_SOURCE_SELECTION_CONFLICT",
      "A saved source set and an explicit original selection cannot be used in the same forecast.");
  const household = resolveHouseholdScope(model);
  if (household.status !== "compiled") throw new ValidationError(household.diagnostics);
  const { householdId, memberIds } = household.value;
  const selection = select({ selectionId: address.selectionId, model, householdId, memberIds, context });
  if (!selection || selection.status === "incomplete")
    return unavailable("HOUSEHOLD_SOURCE_SET_INCOMPLETE", missingSource[selection?.missing ?? "original"]);

  const { medicareMonths, consumerDebtSources, benefitSources, fsaCashSource, fixedIncomeSources,
    retirementCashSource, educationCashSource, educationRothSource, workplaceCashSource, iraConversionSource,
    iraContributionSource, iraCloseoutSource, openingMode, contentionPolicy } = immutableConfiguration(selection.sources);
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
    return unavailable("HOUSEHOLD_SOURCE_SET_INCOMPLETE", missingSource.original);
  if (consumerDebtSources?.length && !compiler.liabilities)
    return unavailable("HOUSEHOLD_DEBT_SETUP_REQUIRED", "Review debt setup to use the selected lender and BANK originals.");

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
    } }),
  });
}
