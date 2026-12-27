import { ValidationError } from "../../diagnostics/index.js";
import type { PortableModelEnvelope } from "../../model/modelVersion.js";
import { admitSelectedRetirementCash, createSelectedRetirementCashParticipant,
  type SelectedRetirementCashOriginal } from "../../simulation/d2/integration/retirementCash/index.js";
import { immutableConfiguration } from "../../simulation/r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../../simulation/run.js";
import { taxBalanceIds, type AuthoritativeState } from "../../state/index.js";
import { objects, resolveHouseholdScope, utcDate } from "./shared.js";
import { createEducationCashParticipant, qualifyEducationCash } from "../../simulation/d2/integration/retirementLifecycle/educationCash.js";
import { createEducationRothParticipant, qualifyEducationRoth } from "../../simulation/d2/integration/retirementLifecycle/educationRoth.js";
import { educationCashSelection, educationRothSelection, type EducationCashSelection, type EducationRothSelection } from "../../simulation/d2/integration/retirementLifecycle/educationSelection.js";
import { createWorkplaceCashParticipant, qualifyWorkplaceCash } from "../../simulation/d2/integration/retirementLifecycle/workplaceCash.js";
import { workplaceCashSelections, type WorkplaceCashSource } from "../../simulation/d2/integration/retirementLifecycle/workplaceSelection.js";
import { createIraConversionParticipant, qualifyIraConversion } from "../../simulation/d2/integration/retirementLifecycle/iraConversion.js";
import { iraConversionSelection, type IraConversionSelection } from "../../simulation/d2/integration/retirementLifecycle/iraConversionSelection.js";
import { createIraCloseoutParticipant, iraCloseoutSelection, qualifyIraCloseout, type IraCloseoutSelection } from "../../simulation/d2/integration/retirementLifecycle/iraCloseout.js";
import type { HouseholdProjectionCompilerRequest } from "./householdProjection.js";

export const workplaceAccountTypes = Object.freeze({ "403b": "403b", governmental_457b: "457b", federal_tsp: "other", sep_ira: "sep_ira", simple_ira: "simple_ira" });
type LifecycleSourceKey = "retirementCashSource" | "educationCashSource" | "educationRothSource" |
  "workplaceCashSource" | "iraConversionSource" | "iraContributionSource" | "iraCloseoutSource";
type LifecycleSourceSelection = { readonly [Key in LifecycleSourceKey]?: HouseholdProjectionCompilerRequest[Key] | undefined };

export const hasSelectedLifecycleSource = (selection: LifecycleSourceSelection): boolean =>
  selection.retirementCashSource !== undefined || selection.educationCashSource !== undefined || selection.educationRothSource !== undefined ||
  selection.workplaceCashSource !== undefined || selection.iraConversionSource !== undefined || selection.iraContributionSource !== undefined ||
  selection.iraCloseoutSource !== undefined;

/** Accounts that can belong to this person's annual IRA inventory. A closed
 * account still needs its year-end evidence. A later opening cannot supply
 * this year's cash, balance or basis. */
export function iraCloseoutModelAccounts(model: PortableModelEnvelope, selection: IraCloseoutSelection) {
  const yearEnd = `${selection.taxYear}-12-31`;
  return objects(model, "Account").flatMap(account => {
    const type = account.account_type;
    if (account.owner_id !== selection.personId || (type !== "traditional_ira" && type !== "sep_ira" && type !== "simple_ira")) return [];
    const openingDate = utcDate(account.opening_date)?.slice(0, 10);
    return [{ account, type, isLaterOpening: openingDate !== undefined && openingDate > yearEnd }];
  });
}

/** A transport address. Original inventories and permission stay with the host. */
export function retirementCashSelection(input: SelectedRetirementCashOriginal): SelectedRetirementCashOriginal {
  const { operationId, eventAt, householdId, personId, sourceAccountId, destinationAccountId, scenarioId,
    sourceId, sourceVersion, contentDigest } = input;
  return immutableConfiguration({ operationId, eventAt, householdId, personId, sourceAccountId, destinationAccountId, scenarioId,
    sourceId, sourceVersion, contentDigest });
}

export function createHouseholdRetirementCashParticipant(model: PortableModelEnvelope, opening: AuthoritativeState,
  input: SelectedRetirementCashOriginal, context: RunContext) {
  const selection = retirementCashSelection(input);
  const scope = resolveHouseholdScope(model);
  const source = opening.accounts[selection.sourceAccountId];
  const bank = opening.accounts[selection.destinationAccountId];
  if (canonicalSerialize(input) !== canonicalSerialize(selection) || scope.status !== "compiled" ||
      selection.householdId !== scope.value.householdId || !scope.value.memberIds.includes(selection.personId) ||
      source?.ownerId !== selection.personId || source.kind !== "retirement" ||
      bank?.ownerId !== selection.householdId || (bank.kind !== "checking" && bank.kind !== "savings"))
    throw new ValidationError({ severity: "error", code: "RETIREMENT_MODEL_IDENTITY_MISMATCH", entityType: "household_projection",
      message: "Selected retirement cash must address a canonical household member, owned retirement account and household BANK account." });
  const participant = createSelectedRetirementCashParticipant(selection);
  const { distribution } = admitSelectedRetirementCash(selection, context);
  const account = objects(model, "Account").find(row => row.account_id === selection.sourceAccountId);
  const accountType = account?.account_type;
  const compatible = distribution.instrumentFamily === "workplace_plan" ? ["traditional_401k", "403b", "457b"].includes(String(accountType))
    : accountType === distribution.instrumentFamily;
  if (!compatible || account?.tax_treatment !== "tax_deferred")
    throw new ValidationError({ severity: "error", code: "RETIREMENT_MODEL_FAMILY_MISMATCH", entityType: "Account",
      entityId: selection.sourceAccountId, message: "The independent distribution must match the canonical retirement account family." });
  const creditPositions = (distribution.withholdingCredits ?? []).map(credit => taxBalanceIds(credit.jurisdiction, String(distribution.taxYear)).creditPositionId);
  return { participant, creditPositions };
}

export function createHouseholdEducationCashParticipant(model: PortableModelEnvelope, opening: AuthoritativeState,
  input: EducationCashSelection, context: RunContext) {
  const selection = educationCashSelection(input), i = selection.identity;
  const scope = resolveHouseholdScope(model);
  const { posting } = qualifyEducationCash(selection, context);
  const bank = opening.accounts[i.destinationAccountId];
  const plans = [i.planAccountId, i.sourceAccountId];
  if (scope.status !== "compiled" || i.householdId !== scope.value.householdId ||
      ![i.ownerId, i.beneficiaryId].every(person => scope.value.memberIds.includes(person)) ||
      (posting.institution === undefined && (bank?.ownerId !== i.ownerId || !["checking", "savings"].includes(bank.kind))) ||
      plans.some(id => opening.accounts[id]?.ownerId !== i.ownerId ||
        !objects(model, "Account").some(account => account.account_id === id && account.account_type === "529")))
    throw new ValidationError({ severity: "error", code: "EDUCATION_MODEL_IDENTITY_MISMATCH", entityType: "household_projection",
      message: "Selected 529 cash must address the canonical owner, beneficiary, plan and independently authorized settlement route." });
  return createEducationCashParticipant(selection);
}

export function createHouseholdEducationRothParticipant(model: PortableModelEnvelope, opening: AuthoritativeState,
  input: EducationRothSelection, context: RunContext) {
  const selection = educationRothSelection(input), { identity: i } = selection.binding;
  const scope = resolveHouseholdScope(model);
  const roth = objects(model, "Account").find(account => account.account_id === i.destinationAccountId);
  if (scope.status !== "compiled" || i.householdId !== scope.value.householdId ||
      ![i.ownerId, i.beneficiaryId].every(person => scope.value.memberIds.includes(person)) ||
      roth?.account_type !== "roth_ira" || roth.tax_treatment !== "tax_free" || opening.accounts[i.destinationAccountId]?.ownerId !== i.beneficiaryId ||
      opening.positions[i.holdingId]?.accountId !== i.planAccountId || [i.planAccountId, i.sourceAccountId].some(id =>
        opening.accounts[id]?.ownerId !== i.ownerId || !objects(model, "Account").some(account => account.account_id === id && account.account_type === "529")))
    throw new ValidationError({ severity: "error", code: "EDUCATION_ROTH_MODEL_IDENTITY_MISMATCH", entityType: "household_projection",
      message: "Selected trustee transfer must address the owned 529 holding and the beneficiary's canonical Roth IRA." });
  qualifyEducationRoth(selection, context);
  return createEducationRothParticipant(selection);
}

export function createHouseholdWorkplaceCashParticipant(model: PortableModelEnvelope, opening: AuthoritativeState,
  input: WorkplaceCashSource, context: RunContext, incomeIds: ReadonlySet<string>) {
  const scope = resolveHouseholdScope(model);
  const accounts = new Map(objects(model, "Account").map(account => [account.account_id, account]));
  const creditPositions = workplaceCashSelections(input).flatMap(selection => {
    const account = accounts.get(selection.destinationAccountId);
    const { posting } = qualifyWorkplaceCash(selection, context);
    if (scope.status !== "compiled" || scope.value.householdId !== selection.householdId || !scope.value.memberIds.includes(selection.personId) ||
        !account || account.account_type !== workplaceAccountTypes[selection.family] ||
        account.tax_treatment !== (posting.taxBucket === "roth" ? "tax_free" : posting.taxBucket === "non_roth_after_tax" ? "mixed" : "tax_deferred") ||
        opening.accounts[selection.destinationAccountId]?.ownerId !== selection.personId)
      throw new ValidationError({ severity: "error", code: "WORKPLACE_CASH_MODEL_IDENTITY_MISMATCH", entityType: "household_projection",
        message: "The independently confirmed plan family, contribution bucket and participant must match the canonical owned account." });
    if (posting.payroll !== undefined && (opening.positions[posting.payroll.positionId]?.accountId !== selection.destinationAccountId ||
        opening.accounts[posting.payroll.bankAccountId]?.ownerId !== posting.payroll.bankOwnerId))
      throw new ValidationError({ severity: "error", code: "WORKPLACE_PAYCHECK_MODEL_IDENTITY_MISMATCH", entityType: "household_projection",
        message: "The signed workplace allocation must match the canonical owned position and BANK account." });
    if (posting.selection.payroll !== undefined && incomeIds.has(posting.selection.payroll.incomeId.toLowerCase()))
      throw new ValidationError({ severity: "error", code: "WORKPLACE_PAYCHECK_DUPLICATE_INCOME", entityType: "household_projection",
        message: "The selected signed paycheck already owns its income occurrence." });
    return (posting.payroll?.withholding ?? []).map(credit => taxBalanceIds(credit.jurisdiction, selection.effectiveAt.slice(0, 4)).creditPositionId);
  });
  return { participant: createWorkplaceCashParticipant(input), creditPositions };
}

export function createHouseholdIraConversionParticipant(model: PortableModelEnvelope, opening: AuthoritativeState,
  input: IraConversionSelection, context: RunContext) {
  const selection = iraConversionSelection(input), scope = resolveHouseholdScope(model);
  const accounts = objects(model, "Account"), from = accounts.find(row => row.account_id === selection.sourceAccountId);
  const to = accounts.find(row => row.account_id === selection.destinationAccountId);
  const rollover = selection.movement === "direct_traditional_rollover";
  const regular = selection.movement === "nondeductible_regular_contribution";
  const { posting } = qualifyIraConversion(selection, context);
  const sourceMatches = regular ? from?.account_type === posting.regularCapacity?.bankKind && posting.regularCapacity !== undefined &&
      opening.accounts[selection.sourceAccountId]?.kind === posting.regularCapacity.bankKind
    : from?.account_type === selection.sourceFamily && from.tax_treatment === "tax_deferred";
  if (scope.status !== "compiled" || scope.value.householdId !== selection.householdId || !scope.value.memberIds.includes(selection.personId) ||
      !sourceMatches || to?.account_type !== (rollover || regular ? "traditional_ira" : "roth_ira") ||
      to.tax_treatment !== (rollover || regular ? "tax_deferred" : "tax_free") || [selection.sourceAccountId, selection.destinationAccountId].some(id => opening.accounts[id]?.ownerId !== selection.personId))
    throw new ValidationError({ severity: "error", code: "IRA_CONVERSION_MODEL_IDENTITY_MISMATCH", entityType: "household_projection",
      message: "The selected IRA movement must match the independently permitted source and destination account families of the same owner." });
  return createIraConversionParticipant(selection);
}

export function createHouseholdIraCloseoutParticipant(model: PortableModelEnvelope, input: IraCloseoutSelection, context: RunContext) {
  const selection = iraCloseoutSelection(input), scope = resolveHouseholdScope(model);
  const { year } = qualifyIraCloseout(selection, context);
  const modelAccounts = iraCloseoutModelAccounts(model, selection);
  const inventory = new Map(year.accounts.map(original => [original.accountId, original.family]));
  if (scope.status !== "compiled" || scope.value.householdId !== selection.householdId || !scope.value.memberIds.includes(selection.personId) ||
      modelAccounts.some(({ account, type, isLaterOpening }) => isLaterOpening
        ? inventory.has(String(account.account_id)) : inventory.get(String(account.account_id)) !== type))
    throw new ValidationError({ severity: "error", code: "IRA_CLOSEOUT_MODEL_INVENTORY_MISMATCH", entityType: "household_projection",
      message: "The independently authored IRA closeout must include the selected owner's eligible canonical accounts for that tax year and exclude accounts opened later." });
  return createIraCloseoutParticipant(selection);
}
