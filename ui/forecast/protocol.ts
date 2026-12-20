import type { PersonalDraft, ForecastRequest, PersonalForecastReadModel } from "../../src/application/personalMvp.js";
import type { HouseholdForecastPoint } from "../../src/application/householdProjection.js";
import type { HouseholdEvidenceProof, HouseholdEvidenceSelection } from "../../src/application/mortgageChartData.js";
import type { inspectMonthlyMoney } from "../../src/application/monthlyMoney.js";
import type { MortgageWindow } from "../../src/application/mortgageChartData.js";
export type { ForecastWorkerRequest, ForecastWorkerResult, ForecastWorkerResponse } from "../../src/application/interactiveForecast.js";

/** One immutable proof per worker; only selected original points cross per request.
 * Replay addresses carry their original dates/trace IDs, with basis attached once. */
export type EvidenceSelection = HouseholdEvidenceSelection;
export type EvidenceWorkerRequest = EvidenceSelection & {
  readonly requestId: number;
  readonly fingerprint: string;
  readonly points: readonly HouseholdForecastPoint[];
  readonly source?: { readonly basis?: HouseholdEvidenceProof; readonly model: PersonalDraft; readonly diagnosticCatalogs?: import("../../src/application/forecastDiagnosticTransport.js").ForecastCatalogTable };
};
export type EvidenceWorkerResponse = Pick<EvidenceWorkerRequest, "operation" | "requestId" | "fingerprint" | "startIndex" | "liabilityId"> & {
  /** Elapsed time at notification delivery. Model-backed receipt and restore
   * milestones may be released in order after independent source admission. */
  readonly durationMs?: number;
  readonly verification?: import("../../src/application/mortgageChartData.js").HouseholdReplayVerificationCounts;
  /** A sample at notification delivery, never a physical/peak heap claim. */
  readonly workerHeapBytes?: number;
  readonly measurements?: import("../../src/application/mortgageChartData.js").HouseholdEvidenceMeasurements;
  readonly ownership?: "retained_source" | "transported_source" | "missing_source";
  /** True only after original proof, period, catalog and trace identity checks. */
  readonly sourceIdentityMatched?: boolean;
} & (
  | { readonly outcome: "progress"; readonly phase: "received" | "source_bound" | "restored" | "projected" | import("../../src/application/mortgageChartData.js").HouseholdEvidencePhase }
  | { readonly outcome: "result"; readonly detail?: ReturnType<typeof inspectMonthlyMoney>; readonly window?: MortgageWindow }
  | { readonly outcome: "error"; readonly error: string }
);

export interface StandaloneWorkerRequest {
  readonly operation: "standalone_forecast";
  readonly requestId: number;
  readonly model: PersonalDraft;
  readonly request: ForecastRequest;
}
export type StandaloneWorkerResponse = Pick<StandaloneWorkerRequest, "operation" | "requestId"> & (
  | { readonly outcome: "result"; readonly result: PersonalForecastReadModel; readonly durationMs: number }
  | { readonly outcome: "error"; readonly error: string }
);
