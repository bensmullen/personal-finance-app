import type { PersonalModelValidationReport } from "../../src/application/modelPortability.js";
export const fields: Record<string,string> = { model_format_version: "Model format", financial_specification_version: "Financial specification",
  specification_version: "Legacy version", model_id: "Model identity", objects: "Model records" };
export function importCause(issue: PersonalModelValidationReport["issues"][number]) {
  switch (issue.code) {
    case "MODEL_MIGRATION_REQUIRED": return "The file uses an older format. Prepare a migrated copy before importing.";
    case "MODEL_MIGRATION_UNAVAILABLE": return "This legacy file does not distinguish its model and financial versions. Request a current export.";
    case "UNSUPPORTED_MODEL_FORMAT": return "This model format is unsupported. Choose a current export.";
    case "UNSUPPORTED_FINANCIAL_SPECIFICATION": return "The file uses an unsupported financial specification. Request a compatible export.";
  }
  if (issue.message === "Portable model JSON is malformed") return "The file is not valid JSON. Choose an intact model export.";
  const field = issue.fieldPath && Object.hasOwn(fields, issue.fieldPath) ? fields[issue.fieldPath] : "File structure";
  return field + (issue.message.includes("missing") ? " is missing." : issue.message.includes("must be arrays") ?
    " contains a record collection that is not a list." : issue.message.includes("unsupported envelope") ?
    " contains an unsupported top-level field." : " is invalid.") + " Choose a corrected export.";
}
