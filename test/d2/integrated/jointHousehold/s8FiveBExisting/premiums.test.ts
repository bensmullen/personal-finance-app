import { expect, it } from "vitest";
import { assertBalanced } from "../../../../../src/accounting/index.js";
import { attachAftertaxPremiums, registerAftertaxPremiumSourcePort } from "../../../../../src/simulation/d2/integration/aftertaxPremiums/index.js";
import { attachMedicareBank } from "../../../../../src/simulation/d2/integration/medicareBank/index.js";
import { applyHouseholdExecutionOverlay, replayHouseholdForecastWindow, runHouseholdKernel } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { createAuthoritativeState } from "../../../../../src/state/index.js";
import { money } from "../../../../../src/values/index.js";
import { publishPremiumOriginal, request as premiumTemplate } from "../../householdBankCardAftertax/scenario.js";
import { uuid } from "../../medicareBank/scenario.js";
import { date, family } from "./household.js";
import { scenario } from "./scenario.js";

it("separates a zero-net SSA premium, another member's paid Medicare bill and the employee's BANK premium", () => {
  const f = scenario("paid-premiums", uuid(8940), { months: 2, treasury: false, zeroSsa: true });
  const { runContext } = f;
  const { kernel: base, executable } = f.compile();
  const { book, standaloneBank: month } = f.ssa!;
  if (month === undefined) throw new Error("Expected a separately authored CMS BANK inventory");
  const standalone = month.input.bank.map(({ source }) => {
    const original = book.expectedExpenses.get(source.original.sourceId)!;
    return { ...original.confirmation, householdExpenseSource: source };
  });
  expect(standalone).toHaveLength(1);
  expect(standalone[0]).toMatchObject({ obligation: { personId: family.retiree, payerId: family.retiree,
    effectiveAt: date("2026-01-03"), memberObligation: money("41.23") },
    bank: { householdId: family.household, payerId: family.retiree, accountId: family.personal } });
  const template = premiumTemplate();
  const coverage = template.coverages[0]!;
  const ownPlan = { ...template, householdId: family.household, memberIds: [family.worker], coverages: [{
    ...coverage, householdId: family.household, memberIds: [family.worker],
    route: { kind: "aftertax_bank" as const, payerId: family.worker, sourceAccountId: family.checking, evidence: coverage.quote.source },
    eligibility: [{ memberId: family.worker, householdId: family.household, planId: coverage.planId, eligible: true, evidence: coverage.quote.source }],
    quote: { ...coverage.quote, gross: money("124"), employer: money("86.17"), member: money("37.83") },
  }] };
  const address = f.bank.route("cedar-private-insurer-debit", family.worker, family.checking, "debit");
  const health = publishPremiumOriginal(90, ownPlan, runContext, "cedar-independent-insurer", address);
  registerAftertaxPremiumSourcePort({ publisherId: health.ref.original.publisherId,
    readOriginal: ref => ref.sourceId === health.ref.original.sourceId ? health.document : undefined,
  });
  const opening = executable.reconciledOpeningState;
  // This independent CMS authority uses a titled household BANK account.
  // The member's permitted debit is distinct from legal account ownership.
  const state = createAuthoritativeState({ ...opening,
    accounts: { ...opening.accounts, [family.personal]: { ...opening.accounts[family.personal]!, ownerId: family.household } },
    liabilities: { ...opening.liabilities,
      [standalone[0]!.payable.liabilityId]: { id: standalone[0]!.payable.liabilityId, balance: money("0") },
      [health.document.confirmation.payable.liabilityId]: { id: health.document.confirmation.payable.liabilityId, balance: money("0") },
    },
  });
  const cms = attachMedicareBank({ kernel: applyHouseholdExecutionOverlay(base, { reconciledOpeningState: state }, runContext),
    version: "medicare-bank/v2", asOf: date(f.message.request.asOf), request: month.document.request, confirmed: standalone,
    irmaaPins: month.document.irmaaPins, representations: [],
  });
  expect(cms.netCashCoverage, canonicalSerialize(cms.diagnostics)).toBe("complete");
  const premium = attachAftertaxPremiums({ kernel: cms.kernel, request: ownPlan,
    asOf: date(f.message.request.asOf), runContext, representations: [],
    confirmed: [{ ...health.document.confirmation, householdExpenseSource: health.ref }],
  });
  expect(premium.admittedOperationIds).toHaveLength(1);
  const { kernel } = premium;
  const detail = runHouseholdKernel({ kernel, runContext, resultTier: "detail" });
  const independent = reference({ compiled: kernel.executable, runContext });
  const summary = runHouseholdKernel({ kernel, runContext });
  expect(detail.reachedThrough, canonicalSerialize(detail.diagnostics)).toBe(runContext.simulationEnd);
  expect(canonicalSerialize(independent.state)).toBe(canonicalSerialize(detail.state));
  expect(canonicalSerialize(summary.state)).toBe(canonicalSerialize(detail.state));
  expect(detail.periods.map(period => period.cash)).toEqual([money("1124.33"), money("1788.81")]);
  expect(detail.state.accounts[family.benefitBank]?.cash).toEqual(money("0"));
  expect(detail.state.accounts[family.personal]?.cash).toEqual(money("0.83"));
  const transactions = detail.periods.flatMap(period => period.transactions);
  for (const tx of transactions) assertBalanced(tx);
  const ssa = transactions.find(tx => tx.type === "ssa_medicare_same_event");
  expect(ssa?.legs.map(leg => [leg.type, leg.amount.amount.toString()])).toEqual([["expense", "91.37"], ["income", "91.37"]]);
  expect(detail.periods.map(period => period.cashFlow?.expenseCashSettlement)).toEqual([money("41.23"), money("37.83")]);
  const settlements = transactions.filter(tx => tx.type === "expense_settlement");
  expect(settlements.map(tx => tx.legs.filter(l => l.type === "cash").map(l => [l.accountId, l.amount.amount.toString()])))
    .toEqual([[[family.personal, "41.23"]], [[family.checking, "37.83"]]]);
  expect(settlements.flatMap(tx => tx.legs).some(leg => leg.type === "expense")).toBe(false);
  expect(canonicalSerialize(replayHouseholdForecastWindow(summary, f.periods[1]!).state)).toBe(canonicalSerialize(detail.state));
}, 30_000);
