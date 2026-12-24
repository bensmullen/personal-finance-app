import { expect, it } from "vitest";
import { assertBalanced } from "../../../../../src/accounting/index.js";
import { restoreHouseholdForecastEvidence } from "../../../../../src/application/householdProjection.js";
import { householdEvidenceProof } from "../../../../../src/application/mortgageChartData.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../../src/funding/index.js";
import { completeProvisionalIncomeAdjustmentsKey } from "../../../../../src/rules/tax/contracts.js";
import { createHouseholdTaxParticipant, recognizeFixedIncomeTaxEconomics, taxBalanceIds } from "../../../../../src/simulation/tax/participant.js";
import { qualifyFixedIncomeEvent } from "../../../../../src/simulation/d2/fixedIncome/settlementQualification.js";
import { compileHouseholdKernel, equalHouseholdReplaySummaries, replayHouseholdForecastWindow, runCompiledHouseholdProjection,
  runHouseholdForecastSummary } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { summarizeHouseholdPeriod } from "../../../../../src/simulation/r3/forecastSummary.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { money, Ratio } from "../../../../../src/values/index.js";
import { executeForecastWorkerRequest } from "../../../../../ui/forecast/execute.js";
import { taxRule } from "../../../../fixtures/t1aTaxRules.js";
import { uuid } from "../../medicareBank/scenario.js";
import { at, family } from "./household.js";
import { expenseId, scenario } from "./scenario.js";

const credit = taxBalanceIds("US:FEDERAL", "2026").creditPositionId;
const identity = uuid(8750);
const choices = [
  ["same_day", "77.46", "0.00", "1300.00"],
  ["before", "1377.46", "1300.00", "0.00"],
] as const;

it.each(choices)("reconciles source amounts and BANK funding for the %s bill", (expense, bank, unpaid, settled) => {
  const f = scenario(expense, identity, { expense });
  const { kernel, executable } = f.compile();
  const input = { compiled: executable, runContext: f.runContext };
  const detail = runCompiledHouseholdProjection(input);
  const frozen = reference(input);
  const summary = runHouseholdForecastSummary({ kernel, overlay: executable, runContext: f.runContext });
  expect(detail.reachedThrough, canonicalSerialize(detail.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(frozen.reachedThrough).toBe(detail.reachedThrough);
  expect(summary.reachedThrough).toBe(detail.reachedThrough);
  expect(canonicalSerialize(frozen.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(frozen.periods[0]!.transactions)).toBe(canonicalSerialize(detail.periods[0]!.transactions));
  expect(equalHouseholdReplaySummaries(detail.periods.map(summarizeHouseholdPeriod), summary.periods)).toBe(true);
  const period = detail.periods[0]!;
  const { state } = detail;
  expect(state.accounts[family.checking]?.cash).toEqual(money(bank));
  expect(state.accounts[family.personal]?.cash).toEqual(money("42.06"));
  expect(state.accounts[family.benefitBank]?.cash).toEqual(money("1158.30"));
  expect(state.accounts[family.brokerage]?.cash).toEqual(money("0"));
  expect(period.investmentValue).toEqual(money("1056.00"));
  expect(period.netWorth).toEqual(money("2399.12"));
  expect(state.positions[family.tips]).toMatchObject({ carryingValue: money("1056"), fixedIncome: { basis: money("1056") } });
  expect(state.positions[family.ee]).toMatchObject({ carryingValue: money("0"), fixedIncome: { basis: money("0") } });
  expect(state.positions[family.ee]?.quantity.amount.isZero()).toBe(true);
  expect(state.positions[credit]?.carryingValue).toEqual(money("65.30"));

  const expenseAt = at(expense === "before" ? "2026-01-22" : "2026-01-23");
  const claimId = `obligation:recognition:expense:${expenseId}:${expenseAt}`;
  expect(state.obligations[claimId]).toMatchObject({ originalAmount: money("1300"), outstandingAmount: money(unpaid),
    settlementIds: expense === "before" ? [] : [`settlement:${claimId}`] });
  expect(period.cashFlow?.expenseCashSettlement).toEqual(money(settled));
  if (expense === "before") expect(period.liquidityShortfalls).toContainEqual(expect.objectContaining({
    claimId, evaluatedAt: expenseAt, fundedAmount: money("1134.06"), shortfallAmount: money("165.94"),
  }));

  for (const tx of period.transactions) assertBalanced(tx);
  const deposits = period.transactions.flatMap(tx => tx.legs.filter(leg => leg.type === "cash").filter(leg => leg.posting === "debit")
    .map(leg => [tx.date, leg.accountId, leg.amount.amount.toString()]));
  expect(deposits.sort()).toEqual([
    [at("2026-01-15"), family.checking, "10.56"], [at("2026-01-15"), family.benefitBank, "1158.3"],
    [at("2026-01-19"), family.checking, "702.31"], [at("2026-01-23"), family.checking, "243.4"],
  ].sort());
  const pension = Object.values(state.d2PostedTransactions ?? {}).find(proof => proof.transaction.type === "pension_income")!;
  expect(pension.registration).toMatchObject({ personId: family.retiree, evidence: {
    pension: { paymentId: "cedar-payment:2026-01-19", receiptId: "cedar-receipt:2026-01-19",
      withholding: [{ jurisdiction: "US:FEDERAL", taxYear: "2026", amount: money("37.16") }] },
  } });
  expect(pension.transaction.legs.find(leg => leg.type === "income")?.amount).toEqual(money("739.47"));
  const ssa = period.transactions.find(tx => tx.id === f.ssa!.ssa[0]!.eventId)!;
  expect(ssa.legs.filter(leg => leg.type === "income" || leg.type === "expense").map(leg => [leg.type, leg.amount.amount.toString()]))
    .toEqual([["expense", "91.37"], ["income", "1277.81"]]);
}, 30_000);

it("rolls back the current period when policy cannot resolve a redeem-to-fund BANK contention", () => {
  const f = scenario("unordered", identity, { expense: "unordered" });
  const { executable } = f.compile();
  const opening = canonicalSerialize(executable.reconciledOpeningState);
  for (const execute of [runCompiledHouseholdProjection, reference]) {
    const result = execute({ compiled: executable, runContext: f.runContext });
    expect(result.diagnostics.map(row => row.code)).toContain("HOUSEHOLD_CONTENTION_UNRESOLVED");
    expect(result.periods).toHaveLength(0);
    expect(canonicalSerialize(result.state)).toBe(opening);
  }
}, 30_000);

it.each([
  ["redemption", false, "103.21", "37.91"],
  ["current-accrual", true, "102.85", "37.55"],
] as const)("computes annual federal benefit and Treasury character under the %s election", (election, currentElection, taxDue, remaining) => {
  const f = scenario(`benefit-treasury-tax:${election}`, identity, { currentElection });
  const { executable } = f.compile();
  const federal = taxBalanceIds("US:FEDERAL", "2026");
  const base = taxRule();
  const rule = taxRule(90, { jurisdiction: "US:FEDERAL", filingStatus: "married_joint",
    effectiveFrom: at("2026-01-01"), effectiveUntil: at("2027-01-01"),
    income: { ...base.income!, standardDeduction: money("0"), retirementBenefits: {
      pension: "gross_less_qualified_basis", socialSecurity: {
        lowerThreshold: money("1000"), higherThreshold: money("2000"), lowerTierCap: money("500"),
        provisionalBenefitFraction: Ratio.parse("0.5"), lowerInclusionFraction: Ratio.parse("0.5"), higherInclusionFraction: Ratio.parse("0.85"),
      },
    } },
  });
  const tax = createHouseholdTaxParticipant({ catalog: [rule], ownerId: family.household, simulationStart: f.runContext.simulationStart,
    filingStatuses: { "2026": { householdId: family.household, taxYear: "2026", status: "known", value: "married_joint", sources: [] } },
    benefitPeople: [
      { personId: family.worker, residence: [{ state_jurisdiction: "US:synthetic", effective_date: "2026-01-01" }], eligibility: [] },
      { personId: family.retiree, residence: [{ state_jurisdiction: "US:NY", local_jurisdiction: "US:NY:NYC", effective_date: "2026-01-01" }], eligibility: [] },
    ],
    incomes: [], eligibility: [{ key: completeProvisionalIncomeAdjustmentsKey("2026"), value: true,
      effective_date: "2026-01-01", expiration_date: "2027-01-01" }], diagnostics: [], payments: [],
    settlements: [{ id: "cedar-benefit-2026-final", at: at("2027-04-15"), taxYear: "2026", jurisdiction: "US:FEDERAL" }],
    refundAccountId: family.checking, fundingPolicy: createFundingPolicy({ id: fundingPolicyId("cedar-benefit-tax"),
      orderedSources: [{ kind: "cash_account", accountId: family.checking }], allowPartial: false, insufficientFundsBehavior: "unfunded" }),
  });
  const kernel = compileHouseholdKernel({ ...executable, participants: [...(executable.participants ?? []).filter(p => p.id !== "tax"), tax] },
    f.runContext.simulationStart);
  const input = { compiled: kernel.executable, runContext: f.runContext };
  const actual = runCompiledHouseholdProjection(input), independent = reference(input);
  const summary = runHouseholdForecastSummary({ kernel, runContext: f.runContext });
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(independent.periods[0]!.transactions)).toBe(canonicalSerialize(actual.periods[0]!.transactions));
  const txs = actual.periods[0]!.transactions;
  // Redemption election adds $2.41 to the $66.56 of TIPS character.
  // Including $739.47 pension and half of $1,277.81 SSA gives provisional
  // income of $1,447.345 or $1,444.935. The first tier includes $223.67
  // or $222.47 of SSA, for federal bases of $1,032.11 and $1,028.50.
  expect(txs.find(tx => tx.type === "tax_liability" && tx.legs.some(leg =>
    leg.type === "liability" && leg.entityId === federal.liabilityId))?.legs.find(leg => leg.type === "tax")?.amount).toEqual(money(taxDue));
  expect(txs.find(tx => tx.type === "tax_credit_application" && tx.legs.some(leg =>
    leg.type === "asset" && leg.entityId === federal.creditPositionId))?.legs.find(leg => leg.type === "asset")?.amount).toEqual(money("65.30"));
  expect(actual.state.liabilities[federal.liabilityId]?.balance).toEqual(money(remaining));
  expect(actual.periods[0]!.cash).toEqual(money("2577.82"));
}, 30_000);

it("posts and cold-replays the current-accrual EE redemption with its already recognized interest", () => {
  const f = scenario("physical-ee-current-redemption", identity, { currentElection: true });
  const { executable } = f.compile();
  expect(executable.reconciledOpeningState.positions[family.ee]).toMatchObject({
    carryingValue: money("243.40"), fixedIncome: { basis: money("240.99"), election: "current_accrual",
      previouslyRecognizedFederalInterest: money("2.41") },
  });
  const input = { compiled: executable, runContext: f.runContext };
  const actual = runCompiledHouseholdProjection(input);
  const independent = reference(input);
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(independent.periods[0]!.transactions)).toBe(canonicalSerialize(actual.periods[0]!.transactions));

  const lot = ["series_ee", family.household, family.retiree, family.brokerage, family.ee,
    "cedar-ee-001", "cedar-ee-lot", "cedar-ee-basis", "redemption"];
  const claimId = JSON.stringify(lot);
  const transactionId = `fixed-income:${JSON.stringify([...lot, "2026-01-01", "2026-01-23"])}`;
  const month = actual.periods[0]!;
  const redemption = month.transactions.filter(tx => tx.type === "fixed_income_redemption");
  expect(redemption).toMatchObject([{ id: transactionId, date: at("2026-01-23"),
    legs: [
      { type: "cash", accountId: family.checking, cashFlowClass: "investing", posting: "debit", amount: money("243.40") },
      { type: "asset", entityId: family.ee, posting: "credit", amount: money("243.40") },
    ],
  }]);
  assertBalanced(redemption[0]!);
  expect(Object.values(actual.state.obligations).find(row => row.id === claimId)).toMatchObject({
    economicOwnerId: family.retiree, originalAmount: money("243.40"), outstandingAmount: money("0"),
    originatingRecognitionId: `fixed-income:${claimId}`, settlementIds: [`fixed-income:${claimId}`],
  });
  const terminal = actual.state.positions[family.ee]!;
  expect(terminal).toMatchObject({ carryingValue: money("0"), fixedIncome: { basis: money("0"),
    election: "current_accrual", previouslyRecognizedFederalInterest: money("2.41") } });
  expect(terminal.quantity.amount.isZero()).toBe(true);
  expect(actual.state.accounts[family.checking]?.cash).toEqual(money("1377.46"));
  expect(month.netWorth).toEqual(money("3699.12"));

  const response = executeForecastWorkerRequest(f.message, { now: () => 0 });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response));
  const basis = JSON.parse(JSON.stringify(householdEvidenceProof(response.result.points)));
  const cold = restoreHouseholdForecastEvidence(basis, f.model);
  const replayed = replayHouseholdForecastWindow(cold, f.periods[0]!);
  expect(canonicalSerialize(replayed.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(replayed.periods[0]!.transactions)).toBe(canonicalSerialize(month.transactions));
}, 30_000);

it.each([
  ["noncash accrual", { accrual: true, months: 2 }, "0", "2.43", ["0"]],
  ["redemption election", {}, "243.40", "-243.40", ["2.41"]],
  ["prior current-accrual election", { currentElection: true }, "243.40", "-243.40", ["0"]],
] as const)("qualifies %s against exact Treasury amounts and federal character", (key, options, cash, change, tax) => {
  const f = scenario(key, uuid(8760), { ...options, ssa: false });
  const qualified = qualifyFixedIncomeEvent(f.treasury!.selections[1]!, f.runContext);
  expect(qualified.status).toBe("qualified");
  if (qualified.status !== "qualified") throw new Error(qualified.code);
  expect(qualified.event.effects).toMatchObject([{ cashDelta: money(cash), assetDelta: money(change) }]);
  expect(qualified.event.effects[0]!.taxCharacter.filter(row => row.jurisdiction === "US").map(row => row.taxable.amount.toString()))
    .toEqual(tax);
  const economics = recognizeFixedIncomeTaxEconomics(qualified.event).taxEconomics;
  expect(economics.reduce((sum, row) => sum.plus(row.income.taxableInterest), money("0"))).toEqual(money(tax[0]));
});

it("updates the EE carrying value without funding BANK or consuming acquisition basis", () => {
  const f = scenario("physical-ee-accrual", uuid(8761), { months: 2, ssa: false, accrual: true });
  const { executable, kernel } = f.compile();
  const input = { compiled: executable, runContext: f.runContext };
  const actual = runCompiledHouseholdProjection(input), independent = reference(input);
  const summary = runHouseholdForecastSummary({ kernel, runContext: f.runContext });
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(f.runContext.simulationEnd);
  expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(actual.state));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(actual.state));
  expect(actual.state.positions[family.ee]).toMatchObject({ carryingValue: money("245.83"), fixedIncome: {
    basis: money("240.99"), election: "redemption",
  } });
  expect(actual.state.accounts[family.checking]?.cash).toEqual(money("1836.37"));
  const accrual = actual.periods[1]!.transactions.find(tx => tx.legs.some(leg =>
    leg.type === "asset" && leg.entityId === family.ee && leg.amount.equals(money("2.43"))));
  expect(accrual).toBeDefined();
  expect(accrual!.legs.some(leg => leg.type === "cash")).toBe(false);
  assertBalanced(accrual!);
}, 30_000);

it.each([
  ["one cent", { badQuote: true }, 1, "243.40", "1056.00", "1134.06"],
  ["missing TIPS law", { missingTipsLaw: true }, 0, "0.00", "1000.00", "1366.90"],
] as const)("keeps unrelated valid writes when issuer qualification fails for %s", (key, options, tipsCount, ee, tips, checking) => {
  const f = scenario(key, identity, options);
  const { executable } = f.compile();
  const result = runCompiledHouseholdProjection({ compiled: executable, runContext: f.runContext });
  expect(result.status).toBe("incomplete");
  expect(result.reachedThrough).toBe(f.runContext.simulationEnd);
  expect(result.state.positions[family.ee]?.carryingValue).toEqual(money(ee));
  expect(result.state.positions[family.tips]?.carryingValue).toEqual(money(tips));
  expect(result.state.accounts[family.checking]?.cash).toEqual(money(checking));
  expect(result.periods[0]!.transactions.flatMap(tx => tx.legs).filter(leg =>
    leg.type === "cash" && leg.posting === "debit" && leg.amount.equals(money("10.56")))).toHaveLength(tipsCount);
}, 30_000);
