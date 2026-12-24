import { expect, it } from "vitest";
import { assertBalanced } from "../../../../../src/accounting/index.js";
import { applyFixedIncomeEventAtomically, createAuthoritativeState } from "../../../../../src/state/index.js";
import { canonicalSerialize, runId, scenarioId } from "../../../../../src/simulation/run.js";
import { money, Quantity, Unit } from "../../../../../src/values/index.js";
import { uuid } from "../../medicareBank/scenario.js";
import { at, date, family, installBank, meter } from "./household.js";
import { installTreasury } from "./treasury.js";

it("posts deflation, coupon, and the original-par maturity floor once while retaining the distinct floor tax limitation", () => {
  const run = { runId: runId(uuid(8945)), scenarioId: scenarioId(family.scenario), asOf: at("2026-08-02"),
    dataCutoff: at("2026-08-02"), simulationStart: at("2026-07-01"), simulationEnd: at("2026-09-01") };
  const work = meter(false);
  const bank = installBank("maturity", run.runId, work);
  const tips = installTreasury("maturity", bank, work, { maturity: true }).selections[0]!;
  if (tips.family !== "tips") throw new Error("Expected source-qualified maturity terms");
  const { lotId, basisId, securityId, issueId } = tips.binding.identity;
  const state = createAuthoritativeState({
    accounts: {
      [family.checking]: { id: family.checking, kind: "checking", ownerId: family.household, cash: money("421.19") },
      [family.brokerage]: { id: family.brokerage, kind: "brokerage", ownerId: family.retiree, cash: money("0") },
      [family.personal]: { id: family.personal, kind: "checking", ownerId: family.retiree, cash: money("42.06") },
    },
    positions: { [family.tips]: { id: family.tips, accountId: family.brokerage, quantity: Quantity.parse("1", Unit.of("bond")),
      price: money("1100"), carryingValue: money("1100"), fixedIncome: { family: "tips", householdId: family.household,
        instrumentId: issueId, securityId, lotId, basisId, at: date("2026-07-01"), basis: money("1100") } } },
  });
  const posted = applyFixedIncomeEventAtomically(state, tips, run);
  if (posted.status !== "committed") throw new Error(posted.code);
  expect(posted.event.effects.map(row => [row.kind, row.cashDelta.amount.toString(), row.assetDelta.amount.toString(),
    row.netWorthDelta.amount.toString()])).toEqual([
    ["indexation", "0", "-157.5", "-157.5"], ["computed_coupon", "9.43", "0", "9.43"], ["maturity", "1000", "-942.5", "57.5"],
  ]);
  expect(posted.event.effects[2]!.taxCharacter).toEqual([]);
  expect(posted.event.coverage.some(row => row.affectedOutput.includes("tax") && row.coverage === "incomplete")).toBe(true);
  for (const tx of posted.transactions) assertBalanced(tx);
  expect(state.accounts[family.checking]?.cash).toEqual(money("1430.62"));
  expect(state.accounts[family.personal]?.cash).toEqual(money("42.06"));
  expect(state.accounts[family.brokerage]?.cash).toEqual(money("0"));
  expect(state.positions[family.tips]?.carryingValue).toEqual(money("0"));
  expect(state.positions[family.tips]?.fixedIncome?.basis).toEqual(money("0"));
  const committed = canonicalSerialize(state);
  expect(() => applyFixedIncomeEventAtomically(state, tips, run)).toThrow();
  expect(canonicalSerialize(state)).toBe(committed);
});
