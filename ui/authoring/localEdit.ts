import { getPersonalEditorMetadata, patchPersonalObject, PERSONAL_OBJECT_TYPES, type PersonalDraft, type PersonalSessionSettings } from "../../src/application/personalMvp.js";
import { objectEntries, objectId, objectLabel } from "../entityPresentation.js";
import { entityField } from "./fieldContract.js";
import { canRepairEntityField } from "./entityRepair.js";

export type LocalUndo = { summary: string; restore: () => void };

/** Invert a single editable scalar through the canonical writer. Never restore an
 * envelope, a creation-time fact, an event, an eligibility book or a result. */
export function scalarUndo(before: PersonalDraft, after: PersonalDraft, write: (model: PersonalDraft) => void): LocalUndo | undefined {
  if (before.modelId !== after.modelId) return;
  const changed = [...new Set([...Object.keys(before.objects), ...Object.keys(after.objects)])]
    .filter(key => before.objects[key] !== after.objects[key]);
  const type = PERSONAL_OBJECT_TYPES.find(candidate => candidate === changed[0]);
  if (!type || changed.length !== 1) return;
  const oldRows = objectEntries(before, type);
  const rows = objectEntries(after, type);
  const differences = rows.filter((row, i) => row !== oldRows[i]);
  if (oldRows.length !== rows.length || differences.length !== 1) return;
  const row = differences[0]!;
  const old = oldRows[rows.indexOf(row)]!;
  const id = objectId(type, row);
  if (objectId(type, old) !== id || rows.filter(item => objectId(type, item) === id).length !== 1) return;
  const fields = [...new Set([...Object.keys(old), ...Object.keys(row)])].filter(key => old[key] !== row[key]);
  if (fields.length !== 1) return;
  const field = fields[0]!;
  const value = old[field];
  const descriptor = Object.entries(getPersonalEditorMetadata()[type].fields).find(([key]) => key === field)?.[1];
  if (value === undefined || !descriptor?.mutable || typeof value === "object" && value !== null ||
    typeof row[field] === "object" && row[field] !== null || !canRepairEntityField(type, field, descriptor, value, after)) return;
  const label = entityField(field, type)?.label;
  if (!label) return;
  return { summary: label + " · " + objectLabel(type, row),
    restore: () => write(patchPersonalObject(after, type, id, { [field]: value })) };
}

export function sessionUndo(before: PersonalSessionSettings, after: PersonalSessionSettings, write: (settings: PersonalSessionSettings) => void): LocalUndo | undefined {
  const keys = (Object.keys(after) as (keyof PersonalSessionSettings)[]).filter(key => before[key] !== after[key]);
  if (keys.length !== 1) return;
  const key = keys[0]!;
  const labels = { simulationStart: "Simulation start", simulationEnd: "Simulation end", dataCutoff: "Data cutoff",
    asOf: "As of", baseCurrency: "Base currency", sameInstantCashFlowOrder: "Same-day order" };
  return { summary: labels[key] + " to " + (before[key]?.replaceAll("_", " ") || "blank"), restore: () => write(before) };
}
