import { beforeEach, expect, it } from "vitest";
import { attachSsaMedicare, createSsaMedicareParticipant, validateSsaMedicareReplayHistory } from "../../../../../src/simulation/d2/integration/ssaMedicare/index.js";
import { attachMedicareBank } from "../../../../../src/simulation/d2/integration/medicareBank/index.js";
import { applyHouseholdExecutionOverlay, compileHouseholdKernel, runHouseholdKernel } from "../../../../../src/simulation/householdExecution.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../../src/simulation/r3/replayArtifact.js";
import { createAuthoritativeState } from "../../../../../src/state/index.js";
import { money, USD } from "../../../../../src/values/index.js";
import { bank, confirmations, household, input as medicareInput, payable, person, request } from "../../medicareBank/scenario.js";
import { installIrmaaPublishers, publishIrmaa, resetIrmaaPublishers } from "../../medicareBank/irmaaScenario.js";
import { canonicalSerialize, createInputFingerprint } from "../../../../../src/simulation/run.js";
import { fixture, ids, input } from "../scenario.js";
import { originalReadCounts, publish, registerTestOriginals, resetNativeSources } from "./sources.js";
import { expandedWire, wireField, wireItems } from "../../sharedReceipts/wireFixture.js";

registerTestOriginals();
installIrmaaPublishers();
beforeEach(resetNativeSources);
beforeEach(resetIrmaaPublishers);

function relabel<T>(input: T): T {
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") return value.replaceAll(household, ids.household).replaceAll(person(), ids.person);
    if (Array.isArray(value)) return value.map(visit);
    return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)])) : value;
  };
  return visit(input) as T;
}

it("keeps a standalone BANK premium usable and refuses a second collection for that member and month", () => {
  const { context } = fixture();
  const paymentAccountId = bank(), payableId = payable("part_b");
  const state = createAuthoritativeState({ accounts: {
    [ids.bank]: { id: ids.bank, kind: "checking", ownerId: ids.household, cash: money("2000") },
    [paymentAccountId]: { id: paymentAccountId, kind: "checking", ownerId: ids.person, cash: money("2000") },
  }, liabilities: { [payableId]: { id: payableId, balance: money("0") } } });
  const kernel = compileHouseholdKernel({ reconciledOpeningState: state, reconciledPrimitiveState: {},
    scenarioIdentity: context.scenarioId, scenarioBindings: {}, executionMonths: 1, cashFlowInput: {
      householdId: ids.household, ownerId: ids.person, baseCurrency: USD, cashAccountId: paymentAccountId,
      expensePayableLiabilityId: payableId, incomes: [], expenses: [], events: [],
    } }, context.simulationStart);
  const raw = request("2026-06", ["part_b"]), config = {
    ...medicareInput(raw, kernel), request: relabel(raw), confirmed: relabel(confirmations(raw)),
  };
  const standalone = attachMedicareBank(config);
  expect(standalone.netCashCoverage, JSON.stringify(standalone.diagnostics)).toBe("complete");
  const result = runHouseholdKernel({ kernel: standalone.kernel, runContext: context });
  expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
  expect(result.state.accounts[paymentAccountId]!.cash.equals(money("1920"))).toBe(true);
  expect(restorePortableHouseholdReplayArtifact(createPortableHouseholdReplayArtifact(result)).periods).toEqual(result.periods);
  const addressedSsa = { ...input([]), nativePayments: [publish("2026-06", ["part_b"])] };
  expect(() => attachSsaMedicare(standalone.kernel, addressedSsa)).toThrow("cannot also execute");

  const reverse = attachMedicareBank({ ...config, kernel: attachSsaMedicare(kernel, addressedSsa) });
  if (reverse.netCashCoverage === "complete") {
    const refused = runHouseholdKernel({ kernel: reverse.kernel, runContext: context });
    expect(refused.periods).toHaveLength(0);
    expect(refused.state.accounts[paymentAccountId]!.cash.equals(money("2000"))).toBe(true);
    expect(refused.state.accounts[ids.bank]!.cash.equals(money("2000"))).toBe(true);
    expect(refused.state.ssaMedicarePayments).toBeUndefined();
  } else {
    expect(reverse.diagnostics.some(diagnostic => diagnostic.diagnosticCode === "MEDICARE_DOUBLE_ROUTE")).toBe(true);
  }
});

it.each(["positive", "zero", "empty"] as const)("refuses native and legacy SSA over the complete v2 BANK inventory (%s)", mode => {
  const zero = mode !== "positive";
  const { context } = fixture(2);
  const bankId = bank(), liability = payable("part_b");
  const state = createAuthoritativeState({ accounts: {
    [ids.bank]: { id: ids.bank, kind: "checking", ownerId: ids.household, cash: money("2000") },
    [bankId]: { id: bankId, kind: "checking", ownerId: ids.household, cash: money("500") },
  }, liabilities: { [liability]: { id: liability, balance: money("0") } } });
  const kernel = compileHouseholdKernel({ reconciledOpeningState: state, reconciledPrimitiveState: {},
    scenarioIdentity: context.scenarioId, scenarioBindings: {}, executionMonths: 2, cashFlowInput: {
      householdId: ids.household, ownerId: ids.person, baseCurrency: USD, cashAccountId: bankId,
      expensePayableLiabilityId: liability, incomes: [], expenses: [], events: [],
    } }, context.simulationStart);
  const generated = relabel(request("2026-06", mode === "empty" ? [] : ["part_b"], 0,
    { b: zero ? "0" : "7.71", d: "0" }, { part_b: zero ? "0" : "81.13" }));
  const raw = mode === "empty" ? { ...generated, irmaa: { ...generated.irmaa, histories: [], rules: [] } } : generated;
  const config = publishIrmaa(raw, context, kernel), attached = attachMedicareBank(config);
  expect(attached.diagnostics).toEqual([]);
  const native = { ...input([]), nativePayments: [publish("2026-06", [])] };
  const legacy = input();
  const before = canonicalSerialize(state);
  expect(() => attachSsaMedicare(attached.kernel, native)).toThrow(/cannot also execute/);
  expect(() => attachSsaMedicare(attached.kernel, legacy)).toThrow(/cannot also execute/);
  for (const payment of [native, legacy]) {
    const withSsa = attachSsaMedicare(kernel, payment);
    const reverse = attachMedicareBank({ ...config, kernel: withSsa });
    expect(reverse.kernel).toBe(withSsa);
    expect(reverse.diagnostics[0]?.diagnosticCode).toBe("MEDICARE_DOUBLE_ROUTE");
  }
  const { executable } = attached.kernel;
  const [guard] = executable.participants!;
  const forged = applyHouseholdExecutionOverlay(kernel, { participants: [{ ...guard! }] });
  expect(() => attachSsaMedicare(forged, native)).toThrow(/requires its original immutable inventory/);
  const bypassed = applyHouseholdExecutionOverlay(attached.kernel, { participants: [
    guard!, createSsaMedicareParticipant(native),
  ] });
  const refused = runHouseholdKernel({ kernel: bypassed, runContext: context });
  expect(refused.periods).toEqual([]);
  expect(JSON.stringify(refused.diagnostics)).toContain("MEDICARE_DOUBLE_ROUTE");
  expect(canonicalSerialize(refused.state)).toBe(before);
  const ssaOnly = runHouseholdKernel({ kernel: attachSsaMedicare(kernel, native), runContext: context });
  expect(ssaOnly.periods).toHaveLength(2);
  const reads = originalReadCounts.medicare;
  expect(() => validateSsaMedicareReplayHistory([guard!, createSsaMedicareParticipant(native)], state, context, [],
    { at: context.simulationEnd, state: ssaOnly.state })).toThrow(/cannot also execute/);
  expect(originalReadCounts.medicare).toBeGreaterThan(reads);
  const bankOnly = runHouseholdKernel({ kernel: attached.kernel, runContext: context });
  expect(bankOnly.periods, JSON.stringify(bankOnly.diagnostics)).toHaveLength(2);
  const bankWire = expandedWire(createPortableHouseholdReplayArtifact(bankOnly).encoded);
  const artifact = createPortableHouseholdReplayArtifact(ssaOnly), ssaWire = expandedWire(artifact.encoded);
  wireItems(wireField(wireField(ssaWire, "executable"), "participants")).push(
    wireItems(wireField(wireField(bankWire, "executable"), "participants"))[0]!);
  const encoded = JSON.stringify(ssaWire);
  const tampered = { ...artifact, encoded, integrity: createInputFingerprint({ runContext: context, openingState: encoded }) };
  let cause: unknown;
  const beforeRestoreReads = originalReadCounts.medicare;
  try { restorePortableHouseholdReplayArtifact(tampered); } catch (error) { cause = (error as Error).cause; }
  expect(String(cause)).toContain("cannot also execute");
  expect(originalReadCounts.medicare).toBeGreaterThan(beforeRestoreReads);
  const disjoint = attachSsaMedicare(attached.kernel, { ...input([]), nativePayments: [publish("2026-07", [])] });
  const forecast = runHouseholdKernel({ kernel: disjoint, runContext: context });
  expect(forecast.periods, JSON.stringify(forecast.diagnostics)).toHaveLength(2);
  expect(forecast.state.accounts[bankId]!.cash.equals(money(zero ? "500" : "411.16"))).toBe(true);
  expect(restorePortableHouseholdReplayArtifact(createPortableHouseholdReplayArtifact(forecast)).periods).toEqual(forecast.periods);
  expect(canonicalSerialize(state)).toBe(before);
});
