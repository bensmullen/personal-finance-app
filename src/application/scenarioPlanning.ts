import type { PortableModelEnvelope as Model, JsonValue } from "../model/modelVersion.js";
import { objects, UUID, type CanonicalObject } from "./compiler/shared.js";
import { canonicalSerialize } from "../simulation/run.js";
import { sha256 } from "../rules/tax/t1b/contentIdentity.js";

export const planningAdapter = "scenario-planning/v1";
export const planPayChoices = {
  base: "Base salary only",
  bonus: "Base salary + bonus",
  wages: "Base salary + bonus, commission and overtime",
  custom: "Custom included wage components",
  verified: "Verified annual compensation only",
} as const;
export type PlanPay = {
  personId: string;
  /** The D1 additions bucket is the persistent employer/plan group key. */
  sponsorId: string;
  salaryIds: readonly string[];
  componentIds: readonly string[];
  policy: keyof typeof planPayChoices;
  firstYear: number;
  lastYear: number;
};
export type PayOverride = { incomeId: string; personId: string; year: number; monthly: string; reason: string; basis: string };
export type Planning = {
  adapter: typeof planningAdapter;
  defaultPay: "base" | "verified";
  projectedLaw: boolean;
  overrides: readonly PayOverride[];
  plans: readonly PlanPay[];
  starterIds: readonly string[];
};
export const newPlanning = (): Planning => ({
  adapter: planningAdapter, defaultPay: "base", projectedLaw: true, overrides: [], plans: [], starterIds: [],
});
export const currentPlan = (model: Model) => {
  const roots = objects(model, "Scenario").filter(s => s.enabled === true && s.base_scenario_id == null);
  return roots.length === 1 ? roots[0] : undefined;
};
const record = (v: JsonValue | undefined): v is CanonicalObject => !!v && typeof v === "object" && !Array.isArray(v);
const entries = (model: Model) => objects(model, "PrimitiveInstance").filter(p =>
  record(p.parameters) && p.parameters.adapter === planningAdapter && p.scenario_id === currentPlan(model)?.scenario_id);
const id = (v: unknown) => typeof v === "string" && UUID.test(v);
const ids = (v: unknown) => Array.isArray(v) && v.every(id) && v.length === new Set(v).size;
const year = (v: number) => Number.isSafeInteger(v) && v >= 1 && v <= 9998;
const invalid = (): never => { throw new Error("Review conflicting or invalid Planning assumptions before forecasting."); };

const only = (row: object, fields: string[]) => Object.keys(row).every(key => fields.includes(key));
function validate(value: Planning) {
  if (!only(value, ["adapter","defaultPay","projectedLaw","overrides","plans","starterIds"])) return invalid();
  if (value.adapter !== planningAdapter || !["base", "verified"].includes(value.defaultPay) || typeof value.projectedLaw !== "boolean" ||
      !ids(value.starterIds) || !Array.isArray(value.overrides) || !Array.isArray(value.plans)) return invalid();
  const seen = new Set<string>();
  for (const item of value.overrides) {
    if (!item || !only(item, ["incomeId","personId","year","monthly","reason","basis"]) || !id(item.incomeId) || !id(item.personId) || !year(item.year) ||
        typeof item.monthly !== "string" || !/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(item.monthly) ||
        typeof item.reason !== "string" || !item.reason.trim() || item.reason.length > 160 || typeof item.basis !== "string" ||
        seen.has(item.incomeId + item.year)) return invalid();
    seen.add(item.incomeId + item.year);
  }
  for (const [index, item] of value.plans.entries()) {
    if (!item || !only(item, ["personId","sponsorId","salaryIds","componentIds","policy","firstYear","lastYear"]) || !id(item.personId) || typeof item.sponsorId !== "string" || !item.sponsorId.trim() ||
        !year(item.firstYear) || !year(item.lastYear) || item.firstYear > item.lastYear ||
        !ids(item.salaryIds) || !item.salaryIds.length || !ids(item.componentIds) ||
        typeof item.policy !== "string" || !Object.hasOwn(planPayChoices, item.policy) ||
        value.plans.slice(0,index).some(other => other.personId === item.personId &&
          (other.sponsorId === item.sponsorId || other.componentIds.some((id: string) => item.componentIds.includes(id))) &&
          other.firstYear <= item.lastYear && other.lastYear >= item.firstYear)) return invalid();
  }
  return value;
}

/** Disabled adapter follows the existing annual-fact transport convention.
 * Only scenario choices and source references persist. No annual salary book. */
export function planning(model: Model): Planning | undefined {
  const rows = entries(model);
  if (!rows.length) return undefined;
  const row = rows[0]!;
  if (rows.length !== 1 || !currentPlan(model) || row.enabled !== false || row.primitive_id !== "P03" ||
      row.start_date != null || row.end_date != null || !record(row.input_bindings) || Object.keys(row.input_bindings).length ||
      !id(row.primitive_instance_id) || objects(model,"PrimitiveInstance").filter(p => p.primitive_instance_id === row.primitive_instance_id).length !== 1) return invalid();
  return validate(row.parameters as Planning);
}
export function savePlanning(model: Model, config: Planning, makeId: () => string): Model {
  const scenario = currentPlan(model);
  if (!scenario) throw new Error("Choose one Current Plan first.");
  planning(model);
  const old = entries(model)[0], key = old?.primitive_instance_id ?? makeId();
  const other = objects(model, "PrimitiveInstance").filter(p => p !== old);
  if (!id(key) || other.some(p => p.primitive_instance_id === key)) return invalid();
  return { ...model, objects: { ...model.objects, PrimitiveInstance: [...other, {
    primitive_instance_id: key, scenario_id: scenario.scenario_id!, primitive_id: "P03", enabled: false,
    input_bindings: {}, parameters: validate(config),
  }] } };
}

export function payBasis(model: Model, income: CanonicalObject) {
  const primitive = objects(model, "PrimitiveInstance").find(p => p.primitive_instance_id === income.growth_model_id);
  const rate = primitive && record(primitive.input_bindings) ? primitive.input_bindings.rate : undefined;
  const assumption = objects(model, "Assumption").find(a => a.assumption_id === rate);
  const event = objects(model, "Event").find(e => e.event_id === income.related_event_id);
  return sha256(canonicalSerialize([income.income_id, income.owner_id, income.source ?? null, income.amount, income.frequency,
    income.start_date, income.end_date ?? null, income.gross_or_net ?? null, income.income_type, income.related_event_id ?? null,
    event?.start_date ?? null, event?.enabled ?? null, income.growth_model_id ?? null, rate ?? null, assumption?.value ?? null, assumption?.unit ?? null]));
}

export function payOverrides(model: Model, income: CanonicalObject, config: Planning | undefined) {
  const rows = config?.overrides.filter(row => row.incomeId === income.income_id) ?? [];
  if (!rows.length) return {};
  if (rows.some(row => row.personId !== income.owner_id || income.income_type !== "salary" || income.frequency !== "monthly" ||
      income.gross_or_net !== "gross" || row.basis !== payBasis(model, income))) {
    throw new Error("Salary changed. Review or remove its override in Planning assumptions.");
  }
  return { modeledMonthlyPay: Object.fromEntries(rows.map(row => [row.year, row.monthly])) as Readonly<Record<string, string>> };
}

export function changeOverride(model: Model, incomeId: string, year: number, edit: { monthly: string; reason: string } | undefined, makeId: () => string, projectedLaw = false) {
  const config = planning(model) ?? { ...newPlanning(), defaultPay: "verified" as const, projectedLaw };
  const overrides = config.overrides.filter(row => row.incomeId !== incomeId || row.year !== year);
  if (edit) {
    const income = objects(model, "Income").find(row => row.income_id === incomeId);
    if (!income || income.income_type !== "salary" || income.gross_or_net !== "gross" || income.frequency !== "monthly" ||
      year < Number(String(currentPlan(model)?.start_date).slice(0, 4)) || year + "-01-01" >= String(currentPlan(model)?.end_date)) return invalid();
    overrides.push({ ...edit, year, incomeId, personId: String(income.owner_id), basis: payBasis(model, income) });
  }
  return savePlanning(model, { ...config, overrides }, makeId);
}
