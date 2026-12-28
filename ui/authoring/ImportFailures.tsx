import type { PersonalModelValidationReport } from "../../src/application/modelPortability.js";
import { LocalFailure } from "./LocalFailure.js";

import { importField, importCause } from "./importCause.js";

export function ImportFailures({ report, choose, migrate }: {
  report: PersonalModelValidationReport; choose: () => void; migrate: () => void;
}) {
  const issues = new Map(report.issues.map(issue => [JSON.stringify([issue.code, issue.fieldPath, issue.message]),issue]));
  return <>{[...issues.values()].map((issue,index) => {
    const migration = issue.code === "MODEL_MIGRATION_REQUIRED" && report.explicitMigrationAvailable;
    return <LocalFailure site="file-inspection" key={JSON.stringify([issue.code,issue.fieldPath,issue.message])} operation={"Import check " + (index+1)} problem={importCause(issue)}
      action={migration ? "Prepare migrated copy" : "Choose corrected file"} repair={migration ? migrate : choose}
      reference={[issue.code, importField(issue.fieldPath) ? issue.fieldPath : undefined].filter(Boolean).join(" · ")} />;
  })}</>;
}
