import type { PortableModelEnvelope } from "../../model/modelVersion.js";
import { rejectConsumerDebtSource, type ConsumerDebtOriginalAddress, type ConsumerDebtSourceBinding,
  type ConsumerDebtRunScope } from "../../simulation/d2/integration/b1Shared/references.js";
import type { VerticalSlice4Input } from "../../simulation/verticalSlice4.js";
import { UUID, canonicalId, objects, type HouseholdScope } from "./shared.js";
import type { CompileResult } from "./types.js";

export type { ConsumerDebtSourceBinding } from "../../simulation/d2/integration/b1Shared/references.js";

const addressFields = ["publisherId", "locator", "revisionId"];
const bindingFields = ["version", "family", "liabilityId", "householdId", "personId", "legalOwnerId",
  "bankAccountId", "scenarioId", "issuerId", "issuerAccountId", "issuer", "bank"];

const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256;

function ownRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === fields.length && fields.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value");
  });
}

function address(value: unknown): value is ConsumerDebtOriginalAddress {
  return ownRecord(value, addressFields) && addressFields.every(key => text(value[key]));
}

function binding(value: unknown): value is ConsumerDebtSourceBinding {
  const fields = value !== null && typeof value === "object" && Object.hasOwn(value, "serviceIssuer")
    ? [...bindingFields, "serviceIssuer"] : bindingFields;
  if (!ownRecord(value, fields) || value.version !== "b1-debt-source/v1" ||
      !address(value.issuer) || !address(value.bank) || value.issuer.publisherId === value.bank.publisherId ||
      !text(value.issuerId) || !text(value.issuerAccountId)) return false;
  if (fields !== bindingFields && (!address(value.serviceIssuer) || value.serviceIssuer.publisherId !== value.issuer.publisherId ||
      (value.family !== "heloc" && value.family !== "credit_card"))) return false;
  return ["liabilityId", "householdId", "personId", "legalOwnerId", "bankAccountId", "scenarioId"].every(key => {
    const id = value[key];
    return typeof id === "string" && UUID.test(id) && id.toLowerCase() === id;
  });
}

/** Validate portable intent against canonical identities without reading a publisher in preview. */
export function compileConsumerDebtSourceBindings(model: PortableModelEnvelope, scope: HouseholdScope, raw: unknown):
  CompileResult<readonly ConsumerDebtSourceBinding[]> {
  const invalid = (message: string, entityId?: string): CompileResult<never> => ({
    status: "invalid_model", diagnostics: [{ severity: "error", code: "B1_DEBT_SOURCE_BINDING_INVALID",
      entityType: "Liability", ...(entityId === undefined ? {} : { entityId }), message }],
  });
  if (raw === undefined) return { status: "compiled", value: Object.freeze([]), diagnostics: [] };
  if (!Array.isArray(raw)) return invalid("Expected a list of consumer debt source references");
  const liabilities = new Map(objects(model, "Liability").map(row => [canonicalId(row, "liability_id"), row]));
  const accounts = new Map(objects(model, "Account").map(row => [canonicalId(row, "account_id"), row]));
  const scenarios = new Set(objects(model, "Scenario").map(row => canonicalId(row, "scenario_id")));
  const keys = new Set<string>();
  const bindings: ConsumerDebtSourceBinding[] = [];
  for (const row of raw as readonly unknown[]) {
    if (!binding(row)) return invalid("Expected versioned reference-only issuer and BANK addresses");
    const key = JSON.stringify([row.scenarioId, row.liabilityId]);
    const liability = liabilities.get(row.liabilityId);
    const account = accounts.get(row.bankAccountId);
    const owner = String(liability?.owner_id).toLowerCase();
    const bankOwner = String(account?.owner_id).toLowerCase();
    if (keys.has(key) || !scenarios.has(row.scenarioId) || row.householdId !== scope.householdId ||
        !scope.memberIds.includes(row.personId) || row.legalOwnerId !== owner ||
        (owner !== row.personId && owner !== scope.householdId) ||
        (bankOwner !== row.personId && bankOwner !== scope.householdId) ||
        (account?.account_type !== "checking" && account?.account_type !== "savings") ||
        liability?.liability_type !== row.family || !["auto", "student", "heloc", "credit_card"].includes(row.family)) {
      return invalid("Consumer debt source reference conflicts with canonical scenario, family, ownership, or BANK account", row.liabilityId);
    }
    keys.add(key);
    bindings.push(Object.freeze({ ...row, issuer: Object.freeze({ ...row.issuer }), bank: Object.freeze({ ...row.bank }),
      ...(row.serviceIssuer === undefined ? {} : { serviceIssuer: Object.freeze({ ...row.serviceIssuer }) }) }));
  }
  return { status: "compiled", value: Object.freeze(bindings.sort((a, b) => a.scenarioId.localeCompare(b.scenarioId) ||
    a.liabilityId.localeCompare(b.liabilityId))), diagnostics: [] };
}

export function bindConsumerFixedLoans(input: VerticalSlice4Input, bindings: readonly ConsumerDebtSourceBinding[],
  run: ConsumerDebtRunScope): VerticalSlice4Input {
  if (bindings.length === 0) return input;
  const fixed = bindings.filter(row => row.family === "auto" || row.family === "student");
  const configured = new Set(fixed.map(row => row.liabilityId));
  const selected = new Map(fixed.filter(row => row.scenarioId === run.scenarioId).map(row => [row.liabilityId, row]));
  return Object.freeze({ ...input, loans: Object.freeze(input.loans.map(loan => {
    if (!configured.has(loan.principalLiabilityId)) return loan;
    const binding = selected.get(loan.principalLiabilityId);
    if (binding === undefined) return rejectConsumerDebtSource("Selected scenario lacks a matching fixed loan original reference");
    if (loan.ownerId !== binding.legalOwnerId || input.householdId !== binding.householdId || loan.debtFamily !== binding.family ||
        loan.fundingPolicy.orderedSources.length !== 1 ||
        loan.fundingPolicy.orderedSources[0]?.accountId !== binding.bankAccountId ||
        loan.extraPrincipalPayments?.some(payment => payment.fundingPolicy.orderedSources.length !== 1 ||
          payment.fundingPolicy.orderedSources[0]?.accountId !== binding.bankAccountId))
      return rejectConsumerDebtSource("Selected fixed loan and BANK funding differ from the canonical original reference");
    return Object.freeze({ ...loan, originalSource: {
      version: "fixed-loan-original-reference/v2" as const,
      publisherId: binding.issuer.publisherId, lenderId: binding.issuerId, lenderAccountId: binding.issuerAccountId,
      contractSourceId: binding.issuer.locator, binding, run: Object.freeze({ runId: run.runId, scenarioId: run.scenarioId,
        asOf: run.asOf, dataCutoff: run.dataCutoff, simulationStart: run.simulationStart, simulationEnd: run.simulationEnd }),
    } });
  })) });
}
