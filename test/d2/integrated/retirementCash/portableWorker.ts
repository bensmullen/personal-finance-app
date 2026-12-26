// A new process loads the historical codecs and independently installs the
// selected synthetic books before the worker receives forecast transport.
import "../../../../src/simulation/d2/integration/retirementCash/index.js";
import { readFileSync } from "node:fs";
import { restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { replayHouseholdForecastWindow, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { instant } from "../../../../src/time/index.js";
import { attachRetirementCash, evaluateFundedRmdSatisfaction } from "../../../../src/simulation/d2/integration/retirementCash/index.js";
import { readRetirementRawSource, qualifyRetirementRawSource } from "../../../../src/simulation/d2/integration/retirementCash/source.js";
import { funded, ordinaryHouseholdModel, sources } from "./fundedScenario.js";
import { fixture } from "./scenario.js";
import { expectRetirementReplayRejection } from "../jointHousehold/sourceHistoryEfficiency/retirementReplayRejection.js";
const path = process.env.PFM_RETIREMENT_CASH_TEST_PAYLOAD;
if (!path) throw new Error("RETIREMENT_CASH_TEST_PAYLOAD_MISSING");
const writeResponse = (response: unknown) => new Promise<void>((resolve, reject) => {
  process.stdout.write(JSON.stringify(response), error => error ? reject(error) : resolve());
});
const ordinary = process.env.PFM_ORDINARY_RETIREMENT_WORKER;
if (ordinary !== undefined) {
  const { months, requests, family, revokeOnProjectedRequestId } = JSON.parse(readFileSync(path, "utf8"));
  let withdrawSource: (() => void) | undefined;
  if (ordinary === "present") {
    if (family === "ira_conversion" || family === "ira_backdoor") {
      const { backdoorModel, conversionBooks, conversionModel, regularIraBankBooks } = await import("../retirementLifecycle/conversionFixture.js");
      const fixture = family === "ira_backdoor" ? backdoorModel(months) : conversionModel(months);
      withdrawSource = () => {
        (family === "ira_backdoor" ? regularIraBankBooks : conversionBooks).delete(fixture.run.runId);
      };
    } else if (family === "education_cash_after_roth") {
      const { cashBooks, educationCashAfterRothModel, rothBooks } = await import("../retirementLifecycle/educationFixture.js");
      const { transfer, cash } = educationCashAfterRothModel(months);
      const runId = transfer.f.context.runId;
      rothBooks.set(runId, transfer.document.ports);
      cashBooks.set(runId, cash.document.ports);
      withdrawSource = () => { cashBooks.delete(runId); };
    } else if (family === "workplace_paycheck") {
      const { books, workplacePaycheckModel } = await import("../retirementLifecycle/workplaceFixture.js");
      const { f, source, paycheck } = workplacePaycheckModel();
      books.set(f.context.runId, source.providers);
      withdrawSource = () => { paycheck.source.mode = "withdrawn"; };
    } else if (family === "workplace_cash" || family === "workplace_schedule") {
      const { books, workplaceModel } = await import("../retirementLifecycle/workplaceFixture.js");
      const { f, source, selection } = workplaceModel(months, family === "workplace_schedule");
      books.set(f.context.runId, source.providers);
      if (family === "workplace_schedule") {
        const fundingBook = source.sourceChanges.get("funding")!;
        withdrawSource = () => source.sourceChanges.set("funding", (book, read) => book.query.operationId === selection.operationId
          ? { ...book, coverage: "partial" } : fundingBook(book, read));
      } else withdrawSource = () => { books.delete(f.context.runId); };
    } else ordinaryHouseholdModel(months);
  }
  const responses: unknown[] = [];
  const worker = globalThis as unknown as { onmessage: (event: { data: unknown }) => void;
    postMessage(response: { outcome: string; requestId: number; phase?: string }): void };
  worker.postMessage = response => {
    responses.push(response);
    if (response.outcome === "progress" && response.phase === "projected" && response.requestId === revokeOnProjectedRequestId)
      withdrawSource?.();
  };
  await import("../../../../ui/forecast/household.worker.js");
  for (const data of requests) worker.onmessage({ data });
  await writeResponse(responses);
  process.exit(0);
}
const planEnvironment = process.env.PFM_RETIREMENT_CASH_TEST_PLAN;
// Existing positive launchers can supply documentary plan inputs alongside the artifact.
const legacy = planEnvironment === undefined ? JSON.parse(readFileSync(path, "utf8")) : undefined;
const fundedPlan = planEnvironment === undefined ? legacy.fundedPlan : JSON.parse(planEnvironment);
const sourceMode = process.env.PFM_RETIREMENT_CASH_TEST_SOURCE_MODE ?? "present";
// Reconstruct the synthetic independent publisher, never from artifact bytes.
const f = fundedPlan ? fixture(fundedPlan.months) : undefined;
const plan = f && funded(f, fundedPlan.label, fundedPlan.amounts);
const newKernel = plan && attachRetirementCash(f!.kernel, plan.cash).kernel;
let sourceEvidence;
let negative;
if (fundedPlan) {
  const posted = sourceMode === "present" ? undefined : runHouseholdKernel({ kernel: newKernel!, runContext: f!.context });
  if (sourceMode === "absent") sources.delete(plan!.raw.sourceId);
  if (sourceMode === "tampered") sources.set(plan!.raw.sourceId, { ...plan!.raw,
    availability: plan!.raw.availability.map(a => ({ ...a, knownAt: instant("2099-01-01T00:00:00.000Z") })) });
  const raw = readRetirementRawSource(plan!.reference, f!.context);
  const qualification = raw && qualifyRetirementRawSource(raw, raw.cash.withdrawals.requests[0]!.operationId, f!.context);
  sourceEvidence = { present: !!raw, qualification: qualification?.status ?? "unavailable" };
  if (sourceMode === "present" && (!raw || qualification?.status !== "qualified"))
    throw new Error("RETIREMENT_TEST_INDEPENDENT_PUBLISHER_NOT_QUALIFIED");
  if (sourceMode !== "present") {
    const rejected = runHouseholdKernel({ kernel: newKernel!, runContext: f!.context });
    const satisfaction = evaluateFundedRmdSatisfaction(plan!.reference, posted!.state, f!.context, f!.context.simulationEnd);
    negative = { sourceEvidence, newPosting: { periods: rejected.periods.length, state: canonicalSerialize(rejected.state) },
      satisfaction: { coverage: satisfaction.coverage, reason: satisfaction.reason ?? null,
        satisfied: satisfaction.annual?.obligations.map(o => canonicalSerialize(o.satisfied)) ?? null } };
  }
}
const { artifact, selected } = legacy ?? JSON.parse(readFileSync(path, "utf8"));
if (negative) {
  const rejected = expectRetirementReplayRejection(() => restorePortableHouseholdReplayArtifact(artifact));
  await writeResponse({ rejected, ...negative });
  process.exit(0);
}
const restored = restorePortableHouseholdReplayArtifact(artifact);
const result = replayHouseholdForecastWindow(restored, selected);
const twice = replayHouseholdForecastWindow(restored, selected);
if (canonicalSerialize(result.state) !== canonicalSerialize(twice.state) || canonicalSerialize(result.periods) !== canonicalSerialize(twice.periods))
  throw new Error("RETIREMENT_TEST_REPLAY_CHANGED");
const satisfaction = plan && evaluateFundedRmdSatisfaction(plan.reference, result.state, f!.context, f!.context.simulationEnd);
process.stdout.write(JSON.stringify({ state: canonicalSerialize(result.state), periods: canonicalSerialize(result.periods),
  ...(satisfaction ? { sourceEvidence, satisfaction: { coverage: satisfaction.coverage, reason: satisfaction.reason ?? null,
    satisfied: satisfaction.annual?.obligations.map(o => canonicalSerialize(o.satisfied)) ?? null } } : {}) }));
