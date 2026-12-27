import { readFileSync } from "node:fs";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";
import type { HouseholdForecastPoint } from "../../../../src/application/householdProjection.js";
import { calculationTraceId } from "../../../../src/lineage/index.js";
import { createAuthoritativeState } from "../../../../src/state/index.js";
import { canonicalSerialize, createRunContext, runId, type RunContext } from "../../../../src/simulation/run.js";
import { createMixedMedicareRouteParticipant, medicareRouteRunScopeVersion, prepareMedicareRouteMonthDescriptor,
  readMedicareRouteRunScope, type MedicareRouteRunScopeOriginal } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { compileHouseholdKernel } from "../../../../src/simulation/r3/compiledHousehold.js";
import { restorePortableHouseholdReplayArtifact, type PortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { replayHouseholdForecastWindow, type HouseholdForecastSummaryResult } from "../../../../src/simulation/householdExecution.js";
import { instant, type Period } from "../../../../src/time/index.js";
import { money, USD } from "../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import { bank, household, payable, person, uuid } from "../medicareBank/scenario.js";
import { bankOnCollectionDay, nativeMonthBook, type ObservePaidExpenseRegistration } from "./nativeMonthScenario.js";
import { cutoff, published } from "./scenario.js";

export const dayStart = (date: string) => instant(`${date}T00:00:00.000Z`);
const monthAt = (n: number) => `${2026 + Math.floor((5 + n) / 12)}-${String((5 + n) % 12 + 1).padStart(2, "0")}`;

export function publishedMixedRun(counts: readonly number[], options: {
  readonly variants?: boolean; readonly cash?: string; readonly authorLegacySsaOpening?: boolean; readonly observePaidExpenseRegistration?: ObservePaidExpenseRegistration;
} = {}) {
  const book = nativeMonthBook({ publishRunScopes: true });
  const authored = counts.map(count => {
    const id = runId(uuid(6100 + count));
    const months = Array.from({ length: count }, (_, i) => {
      const settings = options.variants ? [
        [{ elected: ["part_a", "part_b", "part_d"] as const, base: { part_a: "10.17", part_b: "60", part_d: "90" } }],
        [{ gross: "80", bankPayer: 1 }, { award: false, elected: [] as const }],
        [{ ssaParts: ["part_d"] as const, bankPayer: 1 }, { elected: [] as const, grant: true }],
        [{ base: { part_b: "0", part_d: "90" }, surcharge: { b: "0", d: "30" } }],
        [{ award: false, elected: [] as const }],
      ][i % 5] : [{ elected: ["part_a", "part_b", "part_d"] as const,
        base: { part_a: "0", part_b: "60", part_d: "90" }, surcharge: { b: "20", d: "30" } }];
      return book.author(monthAt(i), settings, options.variants && i % 5 === 0 ? bankOnCollectionDay : undefined, undefined, [1], id);
    });
    const context = createRunContext({ runId: id, scenarioId: months[0]!.input.scenarioId, baseCurrency: USD,
      simulationStart: dayStart(`${monthAt(0)}-01`), simulationEnd: dayStart(`${monthAt(count)}-01`), asOf: cutoff, dataCutoff: cutoff });
    return { context, months, count };
  });
  const legacySsaOpening = options.authorLegacySsaOpening ? book.author("2026-05", [{ ssaParts: ["part_b", "part_d"] }]) : undefined;
  book.install(options.observePaidExpenseRegistration);
  const runs = authored.map(({ context, months, count }) => {
    // The publisher decides the complete month set from original source choices.
    // Compile commitments before constructing any consumer or reading artifact wire.
    const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
    const qualified = months.map(month => prepareMedicareRouteMonthDescriptor(month.input));
    const publication: MedicareRouteRunScopeOriginal = { version: medicareRouteRunScopeVersion,
      sourceId: `selected:${runId}`, revisionId: "v1", issuer: "synthetic-route-run-publisher",
      publishedAt: published, knownAt: published, status: "active",
      selection: { runId, scenarioId, householdId: household, asOf, dataCutoff, simulationStart, simulationEnd, baseCurrency: "USD",
        months: qualified.map(({ descriptor }) => {
          const { monthKey, digest } = descriptor;
          return { monthKey, descriptorDigest: digest };
        }) } };
    book.publishScope(runId, [publication]);
    return { context, months, count, publication, qualified };
  });
  const build = ({ context, qualified, count }: typeof runs[number]) => {
    const participant = createMixedMedicareRouteParticipant({ scope: readMedicareRouteRunScope(context).reference!,
      descriptors: qualified.map(month => month.descriptor) });
    const accounts = Object.fromEntries([0, 1, 4, 5].map(n => [bank(n), { id: bank(n), kind: "checking" as const,
      ownerId: n === 5 ? person(1) : household, cash: money(n === 0 ? options.cash ?? "130.17" : n === 1 ? "119.99" : "17.39") }]));
    const liabilities = Object.fromEntries((["part_a", "part_b", "part_d"] as const).flatMap(part => [0, 1].map(n =>
      [payable(part, n), { id: payable(part, n), balance: money("0") }])));
    const opening = createAuthoritativeState({ accounts, liabilities });
    const executable = { reconciledOpeningState: opening, reconciledPrimitiveState: {}, scenarioIdentity: context.scenarioId,
      executionMonths: count, scenarioBindings: {}, participants: [participant] };
    const kernel = compileHouseholdKernel(executable, context.simulationStart);
    return { context, qualified, opening, participant, kernel };
  };
  return { book, runs, build, legacySsaOpening };
}

export function mixedEvidenceRequest(forecast: Pick<HouseholdForecastSummaryResult, "periods" | "runMetadata">,
  basis: PortableHouseholdReplayArtifact, startIndex = 0) {
  const { start, end } = forecast.periods[startIndex]!.period;
  const fingerprint = `household:replay:${forecast.runMetadata.inputFingerprint}:${start}:${end}`;
  const zero = { currency: "USD", amount: "0" };
  const wirePoint: HouseholdForecastPoint = { periodStart: start, periodEnd: end, cash: zero, investmentValue: zero,
    assets: zero, totalAssets: zero, liabilities: zero, totalLiabilities: zero, netWorth: zero, debtPrincipalReduction: zero,
    statementIncome: zero, statementExpenses: zero, gains: zero, operatingCashFlow: zero, investingCashFlow: zero,
    financingCashFlow: zero, investmentContributionPrincipal: zero, fees: zero, unrealizedGain: zero,
    debtBalances: [], liquidityShortfalls: [], traceIds: [fingerprint],
    traceRefs: [{ traceId: calculationTraceId(fingerprint), replayArtifact: { start, end } }] };
  const point: HouseholdForecastPoint = { ...wirePoint, traceRefs: [{ traceId: calculationTraceId(fingerprint), replayArtifact: { basis, start, end } }] };
  return { point, message: { operation: "monthly_evidence" as const, requestId: 1, startIndex, liabilityId: "", fingerprint,
    points: [wirePoint], source: { basis, model: createSyntheticPersonalDraft() } } };
}

export interface MixedPortableWorkerInput {
  readonly count: number;
  readonly source: boolean;
  readonly revoke: boolean;
  readonly selected: Period;
  readonly artifact: PortableHouseholdReplayArtifact;
  readonly message: Omit<ReturnType<typeof mixedEvidenceRequest>["message"], "source"> & {
    readonly source: Omit<ReturnType<typeof mixedEvidenceRequest>["message"]["source"], "basis">;
  };
}

const path = process.env.PFM_MIXED_MEDICARE_PAYLOAD;
if (path !== undefined) {
  const input = JSON.parse(readFileSync(path, "utf8")) as MixedPortableWorkerInput;
  const authoringStarted = performance.now();
  const fixture = input.source ? publishedMixedRun([input.count], { variants: true }) : undefined;
  const authoringMs = performance.now() - authoringStarted;
  const counts = () => ({ ...fixture?.book.scopeMeter });
  const clock = { now: () => performance.now() };
  const { artifact, message } = input;
  const request = { ...message, source: { ...message.source, basis: Object.freeze(artifact) } };
  let projected = false;
  const beforeWorker = counts();
  const workerStarted = performance.now();
  const worker = executeForecastWorkerRequest(request, clock, progress => {
    if (progress.outcome === "progress" && progress.phase === "projected") {
      projected = true;
      if (input.revoke) fixture!.book.controls.medicare = () => undefined;
    }
  });
  const workerMs = performance.now() - workerStarted;
  const beforeSelectedReplay = counts();
  const selectedReplayStarted = performance.now();
  const timings = () => ({ authoringMs, workerMs, selectedReplayMs: performance.now() - selectedReplayStarted,
    beforeWorker, beforeSelectedReplay, afterSelectedReplay: counts() });
  try {
    const restored = restorePortableHouseholdReplayArtifact(artifact);
    const selected = replayHouseholdForecastWindow(restored, input.selected);
    process.stdout.write(JSON.stringify({ worker, projected, timings: timings(),
      state: canonicalSerialize(selected.state), periods: canonicalSerialize(selected.periods) }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ worker, projected, timings: timings(), rejected: true,
      replayError: error instanceof Error ? error.message : String(error) }));
  }
}
