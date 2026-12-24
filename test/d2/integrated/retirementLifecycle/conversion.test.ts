import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { domainId } from "../../../../src/identity/index.js";
import { createRunContext, canonicalSerialize } from "../../../../src/simulation/run.js";
import { Money, USD, money } from "../../../../src/values/index.js";
import { applyIraConversionAtomically, createAuthoritativeState } from "../../../../src/state/index.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { householdEvidenceProof } from "../../../../src/application/mortgageChartData.js";
import { executeForecastWorkerRequest } from "../../../../ui/forecast/execute.js";
import type { EvidenceWorkerRequest, ForecastWorkerRequest } from "../../../../ui/forecast/protocol.js";
import { conversionBooks, conversionModel } from "./conversionFixture.js";

describe("Original direct liquid IRA conversion", () => {
  it("moves the signed gross, leaves regular IRA room alone and blocks stale custody", () => {
    const { run, selection } = conversionModel();
    const from = domainId("account", selection.sourceAccountId), to = domainId("account", selection.destinationAccountId);
    const ownerId = domainId("person", selection.personId);
    const context = createRunContext({ ...run, baseCurrency: USD });
    const open = () => createAuthoritativeState({ accounts: {
      [from]: { id: from, ownerId, kind: "retirement", cash: money("800.20") },
      [to]: { id: to, ownerId, kind: "retirement", cash: money("100.13") },
    } });
    try {
      const state = open(), tx = applyIraConversionAtomically(state, selection, context);
      expect(tx.type).toBe("ira_roth_conversion_direct");
      expect(state.accounts[from]!.cash).toEqual(money("373.83"));
      expect(state.accounts[to]!.cash).toEqual(money("526.50"));
      expect(state.contributions).toBeUndefined();
      expect(tx.legs.reduce((total, leg) => total.plus(leg.posting === "debit" ? leg.amount : leg.amount.negated()), Money.zero(USD))).toEqual(money("0"));
      expect(canonicalSerialize(createAuthoritativeState(state))).toBe(canonicalSerialize(state));
      const stale = open(); stale.accounts[to]!.cash = money("100.12");
      const before = canonicalSerialize(stale);
      expect(() => applyIraConversionAtomically(stale, selection, context)).toThrow(/recipient balances/);
      expect(canonicalSerialize(stale)).toBe(before);
      conversionBooks.delete(run.runId);
      expect(() => createAuthoritativeState(state)).toThrow(/independently authenticated originals/);
    } finally { conversionBooks.delete(run.runId); }
  });

  it("reports only the qualified movement through ordinary forecast and fresh monthly replay", () => {
    const { model, request, run } = conversionModel(12);
    const baseline: ForecastWorkerRequest = { operation: "baseline_forecast", requestId: 1, model, request,
      fingerprint: calculationFingerprint("baseline_forecast", model, request), performanceContext: {
        runId: request.runIdentity, dataClassification: "synthetic", executionLocation: "browser_worker", cacheState: "miss", modelCounts: {},
      } };
    const directory = mkdtempSync(join(tmpdir(), "pfm-ira-conversion-"));
    try {
      const response = executeForecastWorkerRequest(baseline, { now: () => 0 });
      if (response.outcome !== "result" || !("scope" in response.result) || response.result.status === "unavailable") throw new Error(JSON.stringify(response));
      expect(response.result.points).toHaveLength(12);
      expect(response.result.points[0]!.netWorth.amount).toBe("950.34");
      const point = response.result.points[0]!, basis = householdEvidenceProof(response.result.points)!;
      const fingerprint = point.traceRefs.find(ref => ref.replayArtifact !== undefined)!.traceId;
      const evidence: EvidenceWorkerRequest = { operation: "monthly_evidence", requestId: 2, fingerprint, startIndex: 0, liabilityId: "", points: [point],
        source: { basis, model, ...(response.result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: response.result.diagnosticCatalogs }) } };
      const expected = { outcome: "result", detail: { iraConversions: [expect.objectContaining({ gross: "426.37", characterization: "annual_closeout_required" })] } };
      expect(executeForecastWorkerRequest(evidence, { now: () => 0 })).toMatchObject(expected);
      const file = join(directory, "payload.json");
      writeFileSync(file, JSON.stringify({ months: 12, family: "ira_conversion", requests: [evidence, baseline] }));
      const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
        fileURLToPath(new URL("../retirementCash/portableWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, PFM_RETIREMENT_CASH_TEST_PAYLOAD: file, PFM_ORDINARY_RETIREMENT_WORKER: "present" } });
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout.trim(), child.stderr).not.toBe("");
      expect(JSON.parse(child.stdout)).toMatchObject([expected, { outcome: "result", result: { requiresRetirementCashSourceObservation: true } }]);
      conversionBooks.delete(run.runId);
      expect(executeForecastWorkerRequest(evidence, { now: () => 0 })).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
    } finally {
      conversionBooks.delete(run.runId);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 40_000);
});
