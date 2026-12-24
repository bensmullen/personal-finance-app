import { ValidationError } from "../../diagnostics/index.js";
import type { PortableModelEnvelope } from "../../model/modelVersion.js";
import { admitSelectedRetirementCash, createSelectedRetirementCashParticipant,
  type SelectedRetirementCashOriginal } from "../../simulation/d2/integration/retirementCash/index.js";
import { immutableConfiguration } from "../../simulation/r3/compiledHousehold.js";
import { canonicalSerialize, type RunContext } from "../../simulation/run.js";
import { taxBalanceIds, type AuthoritativeState } from "../../state/index.js";
import { objects, resolveHouseholdScope } from "./shared.js";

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
