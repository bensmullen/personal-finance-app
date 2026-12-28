import { getPersonalEditorMetadata, PERSONAL_OBJECT_TYPES, type JsonObject, type PersonalDraft, type PersonalObjectType } from "../../src/application/personalMvp.js";
import { objectEntries, objectId, objectLabel, type DisplayDiagnostic } from "../entityPresentation.js";
import { canRepairEntityField } from "./entityRepair.js";
import { investmentFieldApplies } from "./investmentFields.js";

export interface DiagnosticTarget {
  id: string; type: string; label: string; context?: string; objectType?: PersonalObjectType;
  policy?: "payroll" | "personal" | "historical";
  field?: string; editable: boolean; description?: string;
}
type Entry = { target: DiagnosticTarget; item: JsonObject };
const indexes = new WeakMap<PersonalDraft, Map<string, Entry[]>>();
const record = (item: unknown): item is JsonObject => !!item && typeof item === "object" && !Array.isArray(item);
const safeLabel = (value: unknown, fallback: string) => typeof value === "string" && value && !/[0-9a-f]{8}-[0-9a-f-]{27,}/i.test(value) ? value : fallback;
const limitNames: Record<string, string> = { "401k_additions": "401(k) annual additions", "401k_elective": "401(k) elective deferrals",
  ira_shared: "Shared IRA limit", roth_ira: "Roth IRA limit", hsa_individual: "Individual HSA limit", hsa_family: "Family HSA limit" };

/** One identity index per immutable draft. Only project safe fields from managed records. */
function indexFor(draft: PersonalDraft) {
  const cached = indexes.get(draft);
  if (cached) return cached;
  const index = new Map<string, Entry[]>();
  const add = (item: JsonObject, target: DiagnosticTarget) => {
    if (!target.id || target.id === "undefined") return;
    const list = index.get(target.id) ?? [];
    list.push({ item, target });
    index.set(target.id, list);
  };
  for (const type of PERSONAL_OBJECT_TYPES) for (const item of objectEntries(draft, type)) {
    add(item, { id: objectId(type, item), type, objectType: type, label: safeLabel(objectLabel(type, item), type), editable: false });
  }
  for (const [type, key] of [["EventEffect","event_effect_id"],["ForecastSchedule","id"],["Event","event_id"],["PrimitiveInstance","primitive_instance_id"],["TaxRule","tax_rule_id"],
    ["Plan","plan_id"],["Insurance","insurance_id"],["InsurancePolicy","policy_id"]] as const) {
    for (const item of draft.objects[type] ?? []) {
      if (!record(item)) continue;
      const id = item[key];
      if (typeof id !== "string") continue;
      const limit = Array.isArray(item.contribution_limits) ? item.contribution_limits[0] : undefined;
      const rule = record(limit) ? limitNames[String(limit.kind)] : undefined;
      const adapter = record(item.parameters) ? item.parameters.adapter : undefined;
      const managed = adapter === "d1-payroll-contribution/v1" ? "Payroll contribution" :
        adapter === "payroll-withholding/v1" ? "Paycheck withholding" :
        adapter === "d1-personal-purchase/v1" ? "Investment purchase" :
        adapter === "d1-historical-contribution-scope/v1" ? "Prior contributions" :
        adapter === "u1-scoped-financial-fact/v1" ? "Annual financial fact" : "Managed calculation relationship";
      const label = safeLabel(item.name, rule ?? (type === "TaxRule" ? "Recorded tax rule" : type === "Event" ? "Saved plan activity" :
        type === "PrimitiveInstance" ? managed : type === "ForecastSchedule" ? item.goal === "draw" ? "Scheduled withdrawal" : "Scheduled premium" : type === "EventEffect" ? "Activity effect" : type));
      const dates = [item.effective_date ?? item.start_date, item.expiration_date ?? item.end_date]
        .filter(value => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value)).join(" to ");
      const policy = adapter === "d1-payroll-contribution/v1" ? "payroll" :
        adapter === "d1-personal-purchase/v1" ? "personal" :
        adapter === "d1-historical-contribution-scope/v1" ? "historical" : undefined;
      add(item, { id, type, label, ...(policy ? {policy} : {}), editable: false, description: [type === "TaxRule" ? "Read-only rule" :
        item.enabled === false ? "Disabled record" : "Managed record", dates, rule].filter(Boolean).join(" · ") });
    }
  }
  for (const entries of index.values()) for (const { item, target } of entries) {
    const owner = index.get(String(item.account_id !== target.id ? item.account_id ?? item.owner_id : item.owner_id));
    if (owner?.length === 1) target.context = owner[0]!.target.label;
  }
  indexes.set(draft, index);
  return index;
}

export function exactDiagnosticTargets(draft: PersonalDraft, id: string, fieldPath?: string): readonly DiagnosticTarget[] {
  return (indexFor(draft).get(id) ?? []).map(({ item, target }) => {
    const type = target.objectType;
    if (!fieldPath || !type) return target;
    const fields = getPersonalEditorMetadata()[type].fields;
    if (!Object.hasOwn(fields, fieldPath)) return target;
    const descriptor = (fields as Record<string, Parameters<typeof canRepairEntityField>[2]>)[fieldPath];
    return { ...target, field: fieldPath, editable: canRepairEntityField(type, fieldPath, descriptor, item[fieldPath], draft)
      && (type !== "Investment" || investmentFieldApplies(fieldPath, item)) };
  });
}

export function diagnosticTargets(draft: PersonalDraft, diagnostic: DisplayDiagnostic): readonly DiagnosticTarget[] {
  const ids = new Set([diagnostic.entityId, ...(diagnostic.relatedIds ?? []), diagnostic.ruleId,
    diagnostic.personId, diagnostic.fundingId, diagnostic.accountId, diagnostic.positionId, diagnostic.allocationId, diagnostic.incomeId, diagnostic.householdId]);
  // A generated comparison scenario need not be a saved Scenario record.
  if (diagnostic.scenarioId && indexFor(draft).get(diagnostic.scenarioId)?.some(entry=>entry.target.type==="Scenario"))
    ids.add(diagnostic.scenarioId);
  return [...ids].flatMap(id => {
    if (!id) return [];
    const salary = diagnostic.category === "payroll_source_unsupported" && id === diagnostic.entityId
      ? indexFor(draft).get(id)?.find(entry => entry.target.type === "Income")?.item : undefined;
    const field = salary ? salary.frequency !== "monthly" ? "frequency" : "gross_or_net" : diagnostic.fieldPath;
    const targets = exactDiagnosticTargets(draft, id, id === diagnostic.entityId ? field : undefined);
    if (targets.length === 1) return targets;
    return [{ id, type: "Unresolved reference", label: targets.length ? "Ambiguous recorded reference" : "Reference unavailable in this model", editable: false }];
  });
}
