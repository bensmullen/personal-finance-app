import { readFileSync } from "node:fs";
import { fixture, scope } from "./payrollFixture.js";
import { bank } from "../../health/premiums/payrollBinding/fixtures.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { restoreHouseholdForecastEvidence } from "../../../../src/application/householdProjection.js";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { authoritativeFsaRestrictedPlan } from "../../../../src/state/index.js";
import { instant } from "../../../../src/time/index.js";
import { forecastTransportCounters } from "../../../../src/application/performance.js";
import { domainId } from "../../../../src/identity/index.js";
import type { ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";

const path = process.env.PFM_HEALTH_PAYROLL_PAYLOAD;
if (!path) throw new Error("Missing synthetic payroll worker payload");
const months = Number(process.env.PFM_HEALTH_PAYROLL_MONTHS);
const mode = process.env.PFM_HEALTH_PAYROLL_MODE;
// Install publisher originals before reading the incoming model or request.
const sources = mode === "unregistered" ? undefined : fixture(process.env.PFM_HEALTH_PAYROLL_PUBLISHER!, true, { forwardMonths: months, measureSourceWork: true });
if (mode === "missing") sources?.revokePremium();
if (mode === "wrong_job") sources?.amendWage({ employmentId: "wrong-job" });
if (mode === "wrong_member") sources?.amendWage({ personId: domainId("person", "43910000-0000-4000-8000-000000000099") });
if (mode === "wrong_bank") sources?.amendWage({ bankAccountId: domainId("account", "43910000-0000-4000-8000-000000000099") });
if (mode === "terminated") sources?.amendWage({ effectiveUntil: instant("2026-01-01T00:00:00.000Z") });
const message = JSON.parse(readFileSync(path, "utf8")) as ForecastWorkerRequest;
if (message.operation !== "baseline_forecast") throw new Error("Expected baseline forecast");
const clock = { now: () => 0 };
const response = executeForecastWorkerRequest(message, clock);
if (response.outcome !== "result" || response.result.status === "unavailable" || !("points" in response.result) || !response.result.points.length) {
  process.stdout.write(JSON.stringify({ rejected: true }));
} else {
  const result = response.result;
  const point = result.points[0]!;
  const trace = point.traceRefs.find(row => row.replayArtifact !== undefined)!;
  const basis = householdEvidenceProof(result.points)!;
  const monthlyRequest = { operation: "monthly_evidence" as const, requestId: 2, startIndex: 0, liabilityId: "", fingerprint: trace.traceId,
    points: [point], source: { model: message.model, basis: structuredClone(basis),
      ...(result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: result.diagnosticCatalogs }) } };
  let revokedAtProjection = false;
  const selected = executeForecastWorkerRequest(monthlyRequest, clock, event => {
    if (event.outcome === "progress" && event.phase === "projected" && mode === "late_revoked") {
      sources?.revokePremium();
      revokedAtProjection = true;
    }
  });
  let restoredProof: unknown;
  if (mode === "available") {
    const restored = restoreHouseholdForecastEvidence(structuredClone(basis), message.model);
    const replay = replayHouseholdForecastWindow(restored, { start: instant(point.periodStart), end: instant(point.periodEnd) });
    const restricted = authoritativeFsaRestrictedPlan(replay.state, scope)?.balance;
    restoredProof = { cash: replay.state.accounts[bank]?.cash.amount.toString(), remaining: restricted?.currentRemaining.amount.toString(),
      employeeFunded: restricted?.employeeFunded.amount.toString(), employerFunded: restricted?.employerFunded.amount.toString(),
      transactions: replay.periods.flatMap(period => period.transactions).map(tx => tx.type) };
    sources?.revokePremium();
    let warmRejected = false;
    try { replayHouseholdForecastWindow(restored, { start: instant(point.periodStart), end: instant(point.periodEnd) }); }
    catch { warmRejected = true; }
    if (!warmRejected) throw new Error("Revoked original unexpectedly replayed");
    try {
      restoreHouseholdForecastEvidence(structuredClone(basis), message.model);
      throw new Error("Revoked original unexpectedly restored");
    } catch (error) {
      if (error instanceof Error && error.message === "Revoked original unexpectedly restored") throw error;
    }
  }
  process.stdout.write(JSON.stringify({ cash: result.points.map(point => point.cash.amount), selected: selected.outcome, revokedAtProjection, restoredProof,
    monthly: selected.outcome === "result" ? selected.detail : undefined, measurements: { ...sources?.sourceWork(), ...sources?.producerWork(),
      baselineRequestBytes: Buffer.byteLength(JSON.stringify(message)), baselineResponseBytes: Buffer.byteLength(JSON.stringify(response)),
      monthlyRequestBytes: Buffer.byteLength(JSON.stringify(monthlyRequest)), monthlyResponseBytes: Buffer.byteLength(JSON.stringify(selected)),
      ...forecastTransportCounters(result) } }));
}
