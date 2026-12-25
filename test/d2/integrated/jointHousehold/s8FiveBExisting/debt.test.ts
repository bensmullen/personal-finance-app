import { expect, it } from "vitest";
import { assertBalanced } from "../../../../../src/accounting/index.js";
import { runCompiledHouseholdProjection, runHouseholdForecastSummary } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { money } from "../../../../../src/values/index.js";
import { uuid } from "../../medicareBank/scenario.js";
import { family } from "./household.js";
import { debtIds } from "./debt.js";
import { scenario } from "./scenario.js";

it.each([
  ["funded", "1378.16", "80.06", "161.42", "22.05", "7.95"],
  ["low_cash", "1288.11", "72.11", "183.47", "0", "30"],
  ["bank_withdrawn", "1378.16", "102.11", "183.47", "0", "30"],
] as const)("preserves debt and the unrelated benefit prefix with %s BANK service", (debt, januaryCash, februaryCash, card, credited, unpaid) => {
  const f = scenario(`debt-${debt}`, uuid(8855), { months: 2, debt, ssa: false });
  const { kernel, executable } = f.compile();
  const input = { compiled: executable, runContext: f.runContext };
  const detail = runCompiledHouseholdProjection(input), frozen = reference(input);
  const summary = runHouseholdForecastSummary({ kernel, overlay: executable, runContext: f.runContext });
  expect(detail.periods, canonicalSerialize(detail.diagnostics)).toHaveLength(2);
  expect(canonicalSerialize(frozen.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(frozen.periods.map(row => row.transactions))).toBe(canonicalSerialize(detail.periods.map(row => row.transactions)));
  expect(detail.state.accounts[family.checking]?.cash).toEqual(money("1876.95"));
  expect(detail.state.accounts[family.personal]?.cash).toEqual(money(februaryCash));
  expect(detail.state.liabilities[debtIds.card]?.balance).toEqual(money(card));
  expect(detail.state.liabilities[debtIds.student]?.balance).toEqual(money("0"));
  expect(detail.state.liabilities[debtIds.heloc]?.balance).toEqual(money("60.05"));
  expect(detail.periods[0]!.cash).toEqual(money(januaryCash));
  expect(detail.periods[0]!.issuerCardMinimums).toContainEqual(expect.objectContaining({
    stage: "statement", liabilityId: debtIds.card, statementId: "cedar-card-january", required: money("30.00"),
  }));
  expect(detail.periods[1]!.issuerCardMinimums).toContainEqual(expect.objectContaining({
    stage: "due", statementId: "cedar-card-january", credited: money(credited), unpaid: money(unpaid),
  }));
  const january = detail.periods[0]!.transactions;
  const february = detail.periods[1]!.transactions;
  for (const tx of [...january, ...february]) assertBalanced(tx);
  const cardProofs = Object.values(detail.state.d2PostedTransactions ?? {}).filter(proof =>
    proof.registration.kind === "consumer_debt_original" && proof.registration.evidence.query.binding.liabilityId === debtIds.card);
  expect(cardProofs).toHaveLength(debt === "funded" ? 4 : 3);
  expect(cardProofs.flatMap(proof => proof.transaction.legs.filter(l => l.type === "expense")
    .map(l => [l.posting, l.amount.amount.toString()])).sort()).toEqual([
    ["credit", "11.15"], ["debit", "3.04"], ["debit", "71.23"],
  ].sort());
  expect(cardProofs.flatMap(proof => proof.transaction.legs.filter(l => l.type === "cash").map(l => l.amount.amount.toString())))
    .toEqual(debt === "funded" ? ["22.05"] : []);
}, 30_000);

it("retains the committed January journal and funding when BANK changes the February lender debit by one cent", () => {
  const f = scenario("debt-changed", uuid(8860), { months: 2, debt: "one_cent_changed", ssa: false });
  const { executable } = f.compile();
  const result = runCompiledHouseholdProjection({ compiled: executable, runContext: f.runContext });
  expect(f.debt!.control.reads).toBeGreaterThan(1);
  expect(result.periods).toHaveLength(1);
  expect(result.stoppedAt).toBe(f.periods[1]!.start);
  expect(result.diagnostics.some(row => row.code === "FIXED_LOAN_ORIGINAL_CHANGED")).toBe(true);
  expect(result.state.liabilities[debtIds.student]?.balance).toEqual(money("101.41"));
  expect(result.state.accounts[family.personal]?.cash).toEqual(money("102.11"));
  expect(result.state.accounts[family.checking]?.cash).toEqual(money("1276.05"));
  expect(result.state.identities.postedTransactionIds).toEqual(expect.arrayContaining(result.periods[0]!.transactions.map(tx => tx.id)));
  expect(Object.values(result.state.d2PostedTransactions ?? {}).every(proof => proof.transaction.date < f.periods[1]!.start)).toBe(true);
}, 30_000);

