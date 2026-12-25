import { expect, it } from "vitest";
import { restoreHouseholdForecastEvidence, type PersonalHouseholdForecastReadModel } from "../../../../../src/application/householdProjection.js";
import { boundedEvidencePoints } from "../../../../../src/application/mortgageChartData.js";
import { replayHouseholdForecastWindow, runCompiledHouseholdProjection } from "../../../../../src/simulation/householdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import type { EvidenceWorkerRequest, EvidenceWorkerResponse, ForecastWorkerResponse } from "../../../../../ui/forecast/protocol.js";
import { pensionEntitlement } from "./benefits.js";
import { at, family } from "./household.js";
import { scenario } from "./scenario.js";
import { currentEeWorkerKey, debtWorkerIdentity, fresh, workerIdentity, workerKey } from "./worker.js";
import { debtIds } from "./debt.js";
import { healthCase } from "./health.js";

const f = scenario(workerKey, workerIdentity, { measure: true });
const health = healthCase("elected", 2, "fresh");
const noElection = healthCase("no_election", 2, "fresh");
const pensionTransaction = (month: string) =>
  `pension:${JSON.stringify(["d2-quoted-benefit/v1", family.household, pensionEntitlement, family.retiree, `${month}-19`])}`;
const januaryPension = pensionTransaction("2026-01");

function releasedForecast(response: ForecastWorkerResponse | EvidenceWorkerResponse) {
  if (response.outcome !== "result" || !("result" in response) || !("points" in response.result))
    throw new Error(JSON.stringify(response));
  return response.result;
}

function monthlyRequest(result: PersonalHouseholdForecastReadModel, model: NonNullable<EvidenceWorkerRequest["source"]>["model"], startIndex: number) {
  if (result.status === "unavailable") throw new Error(result.message);
  const selection = { operation: "monthly_evidence" as const, startIndex, liabilityId: "" };
  const { basis, points } = boundedEvidencePoints(result, selection);
  const point = points[0]!;
  const trace = point.traceRefs.find(ref => ref.replayArtifact !== undefined)!;
  expect(trace.replayArtifact).toEqual({ start: point.periodStart, end: point.periodEnd });
  expect(point.traceIds).toContain(trace.traceId);
  const message: EvidenceWorkerRequest = { ...selection, fingerprint: trace.traceId, requestId: 2, points,
    source: { model, basis,
      ...(result.diagnosticCatalogs === undefined ? {} : { diagnosticCatalogs: result.diagnosticCatalogs }) } };
  return { message, basis };
}

function baseline() {
  const result = releasedForecast(executeForecastWorkerRequest(f.message, { now: () => 0 }));
  expect(result.points.map(point => point.periodStart)).toEqual([at("2026-01-01")]);
  return monthlyRequest(result, f.model, 0);
}

it("releases source-qualified combined cash, net worth and gross/net benefits in an actual fresh worker", () => {
  const result = fresh({ mode: "available", request: f.message });
  const forecast = releasedForecast(result.response);
  expect(forecast).toMatchObject({ requiresBenefitSourceObservation: true, requiresFixedIncomeSourceObservation: true,
    reachedThrough: at("2026-02-01") });
  expect(forecast.points).toHaveLength(1);
  const [january] = forecast.points;
  expect(january?.periodStart).toBe(at("2026-01-01"));
  expect(january?.cash).toEqual({ amount: "2577.82", currency: "USD" });
  expect(january?.investmentValue).toEqual({ amount: "1056", currency: "USD" });
  expect(january?.netWorth).toEqual({ amount: "3699.12", currency: "USD" });
  expect(january?.benefitIncome).toHaveLength(2);
  expect(january?.benefitIncome?.find(row => row.family === "ssa")).toMatchObject({
    transactionId: f.ssa!.ssa[0]!.eventId, personId: family.worker, gross: { amount: "1277.81" },
    deposited: { amount: "1158.3" }, withheld: { amount: "28.14" }, medicareDeduction: { amount: "91.37" },
  });
  expect(january?.benefitIncome?.find(row => row.family === "pension")).toMatchObject({
    transactionId: januaryPension, personId: family.retiree, gross: { amount: "739.47" },
    deposited: { amount: "702.31" }, withheld: { amount: "37.16" }, medicareDeduction: { amount: "0" },
  });
  expect(result.observations.EE?.reads).toBeGreaterThan(0);
  expect(result.observations["pension:plan"]?.reads).toBeGreaterThan(0);
  expect(result.responseBytes).toBeGreaterThan(result.requestBytes);
}, 30_000);

it("publishes the addressed liability and actual partial card minimum from a fresh debt worker", () => {
  const debt = scenario("fresh-cedar-debt", debtWorkerIdentity, { months: 2, debt: "funded", ssa: false });
  const output = fresh({ mode: "available", cohort: "debt", request: debt.message });
  const forecast = releasedForecast(output.response);
  expect(forecast).toMatchObject({
    requiresConsumerDebtObservation: true, requiresBenefitSourceObservation: true, requiresFixedIncomeSourceObservation: true,
    reachedThrough: at("2026-03-01"),
  });
  expect(forecast.points.map(point => [point.periodStart, point.cash.amount])).toEqual([
    [at("2026-01-01"), "1378.16"], [at("2026-02-01"), "1957.01"],
  ]);
  const [january, february] = forecast.points;
  expect(february?.revolvingDebtBalances?.find(row => row.liabilityId === debtIds.card))
    .toMatchObject({ family: "credit_card", balance: { amount: "161.42" } });
  expect(february?.revolvingDebtBalances?.find(row => row.liabilityId === debtIds.heloc))
    .toMatchObject({ family: "heloc", balance: { amount: "60.05" } });
  expect(january?.issuerCardMinimums?.find(row => row.stage === "statement"))
    .toMatchObject({ liabilityId: debtIds.card, statementId: "cedar-card-january", required: { amount: "30" } });
  expect(february?.issuerCardMinimums?.find(row => row.stage === "due"))
    .toMatchObject({ liabilityId: debtIds.card, statementId: "cedar-card-january", required: { amount: "30" },
      credited: { amount: "22.05" }, unpaid: { amount: "7.95" } });
  expect(output.observations["student:bank"]?.reads).toBeGreaterThan(0);
  expect(output.observations["credit_card:issuer"]?.reads).toBeGreaterThan(0);
}, 30_000);

it.each([
  [0, "2026-01-01", "619.03", "83.28", "0"],
  [1, "2026-02-01", "772.5", "0", "70.19"],
] as const)("reobserves selected FSA month %i beside a pension in a fresh process", (index, start, change, paid, reimbursed) => {
  const response = executeForecastWorkerRequest(health.message, { now: () => 0 });
  const forecast = releasedForecast(response);
  const release = {
    status: forecast.status,
    reachedThrough: forecast.reachedThrough,
    stoppedAt: forecast.stoppedAt,
    requiresHealthSourceObservation: forecast.requiresHealthSourceObservation,
    requiresBenefitSourceObservation: forecast.requiresBenefitSourceObservation,
    points: forecast.points.map(point => ({ start: point.periodStart, end: point.periodEnd, cash: point.cash })),
    diagnostics: forecast.diagnostics,
  };
  expect(release, JSON.stringify(release)).toMatchObject({ status: "incomplete", reachedThrough: at("2026-03-01"),
    requiresHealthSourceObservation: true, requiresBenefitSourceObservation: true });
  expect(release.stoppedAt).toBeUndefined();
  expect(forecast.points.map(point => [point.periodStart, point.cash.amount])).toEqual([
    [at("2026-01-01"), "1082.28"], [at("2026-02-01"), "1854.78"],
  ]);
  const { message } = monthlyRequest(forecast, health.model, index);
  expect(message.points.map(point => point.periodStart)).toEqual([at(start)]);
  const result = fresh({ mode: "available", cohort: "health", request: message });
  expect(result.response).toMatchObject({ outcome: "result", sourceIdentityMatched: true, ownership: "transported_source",
    fingerprint: message.fingerprint, startIndex: index,
    measurements: { restore: { cache: "cold" } },
    detail: { cashChange: change, health: { medicalPaid: paid, medicalReimbursed: reimbursed },
      benefits: [{ id: pensionTransaction(start.slice(0, 7)), family: "pension", personId: family.retiree,
        gross: "739.47", net: "702.31", withholding: "37.16", medicare: "0" }] },
  });
  expect(result.phases).toContain("projected");
}, 30_000);

it.each([
  ["clinic", "withdraw_after_projection"],
  ["pension history publisher", "withdraw_pension_history_after_projection"],
] as const)("withholds selected February evidence when the %s withdraws during the projected callback", (_publisher, mode) => {
  const forecast = releasedForecast(executeForecastWorkerRequest(health.message, { now: () => 0 }));
  const { message } = monthlyRequest(forecast, health.model, 1);
  const result = fresh({ mode, cohort: "health", request: message });
  expect(result.phases).toContain("projected");
  expect(result.response).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
  expect(result.response).not.toHaveProperty("detail");
}, 30_000);

it("releases two-member no-election baseline and selected evidence only while its independent inventory is active", () => {
  const f = noElection;
  const baseline = fresh({ mode: "available", cohort: "health_no_election", request: f.message });
  expect(baseline.response).toMatchObject({ operation: "baseline_forecast", requestId: f.message.requestId,
    fingerprint: f.message.fingerprint });
  expect(baseline.healthReads?.inventory).toBeGreaterThan(0);
  expect(baseline.healthReads?.frontier).toBeGreaterThan(0);
  const forecast = releasedForecast(baseline.response);
  expect(forecast).toMatchObject({ requiresHealthSourceObservation: true, reachedThrough: at("2026-03-01") });
  expect(forecast.points.map(point => [point.periodStart, point.periodEnd, point.cash.amount])).toEqual([
    [at("2026-01-01"), at("2026-02-01"), "1165.56"],
    [at("2026-02-01"), at("2026-03-01"), "1867.87"],
  ]);
  const { message } = monthlyRequest(forecast, f.model, 1);
  const boundary = { operation: message.operation, requestId: message.requestId, startIndex: 1, liabilityId: "",
    fingerprint: message.fingerprint, ownership: "transported_source" };
  const expectedProgress = { ...boundary, outcome: "progress", phase: "projected", sourceIdentityMatched: true };
  const available = fresh({ mode: "available", cohort: "health_no_election", request: message });
  expect(available.projected).toMatchObject(expectedProgress);
  expect(available.response).toMatchObject({ ...boundary, outcome: "result", sourceIdentityMatched: true,
    measurements: { restore: { cache: "cold" } }, detail: { cashChange: "702.31", benefits: [{
      id: pensionTransaction("2026-02"), family: "pension", personId: family.retiree,
      gross: "739.47", net: "702.31", withholding: "37.16", medicare: "0",
    }] } });
  expect(available.response).not.toHaveProperty("detail.health");
  expect(available.healthReads?.inventory).toBeGreaterThan(0);
  expect(available.healthReads?.frontier).toBeGreaterThan(0);

  const revoked = fresh({ mode: "withdraw_after_projection", cohort: "health_no_election", request: message });
  expect(revoked.projected).toMatchObject(expectedProgress);
  expect(revoked.phases.at(-1)).toBe("projected");
  expect(revoked.response).toMatchObject({ ...boundary, outcome: "error", sourceIdentityMatched: false });
  expect(revoked.response).not.toHaveProperty("detail");
  expect(revoked.response).not.toHaveProperty("window");
}, 30_000);

it("publishes no baseline financial detail when the no-election issuer has already withdrawn coverage", () => {
  const output = fresh({ mode: "withdraw_before_request", cohort: "health_no_election",
    request: noElection.message });
  expect(output.response).toMatchObject({ operation: "baseline_forecast", requestId: noElection.message.requestId,
    fingerprint: noElection.message.fingerprint, outcome: "result", result: { status: "unavailable",
      diagnostics: [expect.objectContaining({ code: "source_not_qualified", entityType: "fsa_cash" })] } });
  expect(output.healthReads?.inventory).toBeGreaterThan(0);
  expect(output.response).not.toHaveProperty("result.points");
}, 30_000);

it("releases the current-accrual EE proceeds as an investing receipt in a fresh worker", () => {
  const f = scenario(currentEeWorkerKey, workerIdentity, { currentElection: true });
  const baseline = fresh({ mode: "available", cohort: "ee_current", request: f.message });
  expect(baseline.response).toMatchObject({ operation: "baseline_forecast", requestId: f.message.requestId,
    fingerprint: f.message.fingerprint });
  const forecast = releasedForecast(baseline.response);
  expect(forecast).toMatchObject({ requiresFixedIncomeSourceObservation: true, reachedThrough: at("2026-02-01"),
    points: [{ cash: { amount: "2577.82" }, investmentValue: { amount: "1056" }, netWorth: { amount: "3699.12" } }] });
  const { message } = monthlyRequest(forecast, f.model, 0);
  const output = fresh({ mode: "available", cohort: "ee_current", request: message });
  expect(output.observations.EE?.reads).toBeGreaterThan(0);
  expect(output.phases.at(-1)).toBe("projected");
  expect(output.response).toMatchObject({ outcome: "result", sourceIdentityMatched: true,
    ownership: "transported_source", fingerprint: message.fingerprint, requestId: message.requestId, startIndex: 0,
    measurements: { restore: { cache: "cold" } }, detail: { cashChange: "2114.57", benefitWithholding: "65.3",
      otherReceipts: "243.4", receipts: [{ label: "Series EE redemption proceeds", accountId: family.checking, amount: "243.4" }] } });
  const revoked = fresh({ mode: "withdraw_after_projection", cohort: "ee_current", request: message });
  expect(revoked.projected).toMatchObject({ sourceIdentityMatched: true, ownership: "transported_source", fingerprint: message.fingerprint });
  expect(revoked.response).toMatchObject({ outcome: "error", sourceIdentityMatched: false, fingerprint: message.fingerprint });
  expect(revoked.response).not.toHaveProperty("detail");
}, 30_000);

it("reconstructs the archived end state and exact journal through independent warm and cold observations", () => {
  const { basis } = baseline();
  const wire = JSON.parse(JSON.stringify(basis));
  const cold = restoreHouseholdForecastEvidence(wire, f.model);
  const warm = restoreHouseholdForecastEvidence(wire, f.model);
  expect(warm).toBe(cold);
  const { executable } = f.compile();
  const detail = runCompiledHouseholdProjection({ compiled: executable, runContext: f.runContext });
  const replay = replayHouseholdForecastWindow(cold, f.periods[0]!);
  expect(canonicalSerialize(replay.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(replay.periods[0]!.transactions)).toBe(canonicalSerialize(detail.periods[0]!.transactions));
  f.bank.fault.sourceId = "ee-redemption";
  f.bank.fault.mode = "wrong_direction";
  try {
    expect(() => restoreHouseholdForecastEvidence(wire, f.model)).toThrow();
    expect(() => restoreHouseholdForecastEvidence(JSON.parse(JSON.stringify(basis)), f.model)).toThrow();
  } finally {
    delete f.bank.fault.sourceId;
    delete f.bank.fault.mode;
  }
}, 30_000);

it.each(["available", "unregistered", "withdraw_after_projection"] as const)("releases selected monthly evidence with %s source authority", mode => {
  const { message } = baseline();
  const result = fresh({ mode, request: message });
  if (mode === "available") {
    expect(result.response).toMatchObject({ outcome: "result", sourceIdentityMatched: true, ownership: "transported_source",
      fingerprint: message.fingerprint, startIndex: 0,
      measurements: { restore: { cache: "cold" } }, detail: {
        benefitWithholding: "65.3", medicareDeduction: "91.37", cashChange: "2114.57",
      } });
    if (!("detail" in result.response)) throw new Error("Missing released monthly detail");
    const benefits = result.response.detail?.benefits;
    expect(benefits).toHaveLength(2);
    expect(benefits?.find(row => row.family === "ssa")).toEqual({ id: f.ssa!.ssa[0]!.eventId, family: "ssa",
      personId: family.worker, gross: "1277.81", net: "1158.3", withholding: "28.14", medicare: "91.37" });
    expect(benefits?.find(row => row.family === "pension")).toEqual({ id: januaryPension, family: "pension",
      personId: family.retiree, gross: "739.47", net: "702.31", withholding: "37.16", medicare: "0" });
    expect(result.phases).toContain("projected");
  } else {
    expect(result.response).toMatchObject({ outcome: "error", sourceIdentityMatched: false });
    expect(result.response).not.toHaveProperty("detail");
    expect(result.phases.includes("projected")).toBe(mode === "withdraw_after_projection");
  }
}, 30_000);
