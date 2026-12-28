import type { PersonalModelValidationReport } from "../../src/application/modelPortability.js";
const fields: Record<string,string> = { model_format_version: "Model format", financial_specification_version: "Financial specification",
  specification_version: "Legacy version", model_id: "Model identity", objects: "Model records" };
const collections = ["Account","Asset","Assumption","Event","Expense","Household","Income","Insurance","Investment",
  "Liability","Person","Plan","PrimitiveInstance","Scenario","TaxRule"];
export function importField(path?: string) {
  if (!path) return;
  if (Object.hasOwn(fields,path)) return fields[path];
  const collection = collections.find(name => path === "objects." + name);
  if (collection) return (collection === "PrimitiveInstance" ? "Calculation" : collection === "TaxRule" ? "Tax rule" : collection) + " records";
}
export function importCause(issue: PersonalModelValidationReport["issues"][number]) {
  switch (issue.code) {
    case "MODEL_MIGRATION_REQUIRED": return "The file uses an older format. Prepare a migrated copy before importing.";
    case "MODEL_MIGRATION_UNAVAILABLE": return "This legacy file does not distinguish its model and financial versions. Request a current export.";
    case "UNSUPPORTED_MODEL_FORMAT": return "This model format is unsupported. Choose a current export.";
    case "UNSUPPORTED_FINANCIAL_SPECIFICATION": return "The file uses an unsupported financial specification. Request a compatible export.";
  }
  if (issue.message === "Portable model JSON is malformed") return "The file is not valid JSON. Choose an intact model export.";
  const field = importField(issue.fieldPath) ?? "File structure";
  if (issue.message.includes("must be arrays")) return field + " · The collection is not a list. Choose a corrected export.";
  return field + (issue.message.includes("missing") ? " is missing." : issue.message.includes("unsupported envelope") ?
    " contains an unsupported top-level field." : " is invalid.") + " Choose a corrected export.";
}
