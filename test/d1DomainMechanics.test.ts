import { describe, expect, it } from "vitest";
import { assertBalanced } from "../src/accounting/index.js";
import { domainId } from "../src/identity/index.js";
import { createAuthoritativeState } from "../src/state/index.js";
import { createPrimitiveRuntimeStateStore } from "../src/simulation/period.js";
import { executeDomainOperation, domainCashAccesses, longTermHolding, type DomainHolding, type DomainMechanicsInput, type DomainOperation } from "../src/simulation/domainMechanics.js";
import type { OperationState } from "../src/simulation/r3/operations.js";
import { taxBalanceIds } from "../src/simulation/tax/contracts.js";
import { decimal, money, quantity, RoundingPolicy, SHARE, USD } from "../src/values/index.js";
import { instant } from "../src/time/index.js";

const id = (suffix: number) => `d1b10000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
const bank = id(1), wrapper = id(2), person = id(3), position = id(4), destination = id(5), roth = id(6);
const facts: DomainOperation["taxFacts"] = { residenceJurisdictions: ["US:PA"], workJurisdictions: [], eligibility: {} };
const holding = (kind: DomainHolding["kind"] = "equity", acquired = "2024-01-01", basis = "600"): DomainHolding => ({ id: position, accountId: wrapper, kind, afterTaxBasis: "200", lots: [{ id: "opening", acquired, quantity: "10", basis }] });
const input = (source = holding()): DomainMechanicsInput => ({ currency: "USD", holdings: [source, { id: destination, accountId: wrapper, kind: "equity", afterTaxBasis: "0", lots: [] }, { id: roth, accountId: wrapper, kind: "equity", afterTaxBasis: "0", lots: [] }], operations: [] });
const opening = (): OperationState => ({ primitiveState: createPrimitiveRuntimeStateStore(), state: createAuthoritativeState({
  contributions: { "prior-ytd": { source: "opening", id: "prior-ytd", at: instant("2026-01-01T00:00:00.000Z"), personId: person, accountId: wrapper, character: "traditional_401k", amount: money("5000", USD), buckets: [{ identity: "402g:person:2026", amount: money("5000", USD), annualLimit: money("24500", USD), ruleIds: ["statutory-capacity"] }] } },
  accounts: {
    [bank]: { id: domainId("account", bank), kind: "checking", ownerId: domainId("person", person), cash: money("10000", USD) },
    [wrapper]: { id: domainId("account", wrapper), kind: "brokerage", ownerId: domainId("person", person), cash: money("0", USD) },
  }, positions: Object.fromEntries([position, destination, roth].map((value, index) => [value, { id: domainId("position", value), accountId: domainId("account", wrapper), quantity: quantity(index === 0 ? "10" : "0", SHARE), price: money("100", USD), carryingValue: money(index === 0 ? "1000" : "0", USD) }])) }),
});
const operation = (kind: DomainOperation["kind"], terms: Partial<DomainOperation> = {}): DomainOperation => ({ id: id(10), at: "2026-01-10T00:00:00.000Z", order: 10, kind, amount: "100", ...(["cash_interest", "insurance_premium", "death_benefit", "indirect_deposit"].includes(kind) ? {} : { holdingId: position }), taxFacts: facts, ...terms });
const netWorth = (candidate: OperationState) => Object.values(candidate.state.accounts).reduce((sum, account) => sum.plus(account.cash.amount), decimal("0"))
  .plus(Object.values(candidate.state.positions).reduce((sum, item) => sum.plus(item.carryingValue.amount), decimal("0")))
  .minus(Object.values(candidate.state.liabilities).reduce((sum, item) => sum.plus(item.balance.amount), decimal("0"))).toString();
const amounts = (candidate: ReturnType<typeof executeDomainOperation>) => ({ bank: candidate.state.accounts[bank]!.cash.amount.toString(), wrapper: candidate.state.accounts[wrapper]!.cash.amount.toString(), units: candidate.state.positions[position]!.quantity.amount.toString(), carrying: candidate.state.positions[position]!.carryingValue.amount.toString(), netWorth: netWorth(candidate) });
const taxes = (candidate: ReturnType<typeof executeDomainOperation>) => Object.fromEntries(Object.entries(candidate.facts.taxEconomics?.[0]?.income ?? {}).filter(([, value]) => !value.isZero()).map(([key, value]) => [key, value.amount.toString()]));
const statements = (candidate: ReturnType<typeof executeDomainOperation>) => Object.fromEntries(["income", "expense", "gain", "loss"].map(type => [type,
  (candidate.facts.transactions ?? []).flatMap(tx => tx.legs).filter(leg => leg.type === type).reduce((sum, leg) => sum.plus(leg.posting === (type === "expense" || type === "loss" ? "debit" : "credit") ? leg.amount.amount : leg.amount.amount.negated()), decimal("0")).toString()]));
const balanced = (candidate: ReturnType<typeof executeDomainOperation>) => { for (const tx of candidate.facts.transactions ?? []) assertBalanced(tx); };

describe("Participant-received employer-plan distribution basis eligibility", () => {
  const distribution = operation("indirect_distribution", { cashAccountId: bank });
  const openingPlan = () => {
    const before = opening();
    before.state.accounts[wrapper] = { ...before.state.accounts[wrapper]!, kind: "retirement" };
    return before;
  };
  const plan = (afterTaxBasis: string) => input({ ...holding(), afterTaxBasis });
  const rejection = (code: string) => expect.objectContaining({
    issues: [expect.objectContaining({ code, entityType: "domain_mechanics" })],
  });
  const expectDistribution = (before: OperationState, configuration: DomainMechanicsInput, result: ReturnType<typeof executeDomainOperation>) => {
    const { creditPositionId } = taxBalanceIds("US:FEDERAL", "2026");
    expect(amounts(result)).toEqual({ bank: "10080", wrapper: "0", units: "9", carrying: "900", netWorth: "11000" });
    expect(result.state.accounts[bank]!.cash.minus(before.state.accounts[bank]!.cash).equals(money("80", USD))).toBe(true);
    expect(result.state.positions[creditPositionId]?.carryingValue.equals(money("20", USD))).toBe(true);
    expect(result.state.positions[position]!.carryingValue.equals(money("900", USD))).toBe(true);
    expect(result.state.positions[position]!.accountId).toBe(wrapper);
    expect(result.state.accounts[wrapper]!.ownerId).toBe(person);
    expect(result.state.accounts[bank]!.ownerId).toBe(person);
    expect(JSON.stringify(result.state.contributions)).toBe(JSON.stringify(before.state.contributions));
    expect(result.facts.taxEconomics).toHaveLength(1);
    expect(result.facts.taxEconomics?.[0]?.income.traditionalDistributions.equals(money("100", USD))).toBe(true);
    expect(result.facts.transactions).toHaveLength(1);
    balanced(result);
    expect([...result.state.identities.postedTransactionIds]).toEqual([result.facts.transactions![0]!.id]);
    const runtime = result.runtime?.domainMechanics as { receipts: Readonly<Record<string, unknown>>; completedOperationIds: readonly string[] };
    expect(runtime).toMatchObject({
      basis: { [position]: "0" },
      receipts: { [distribution.id]: { at: distribution.at, gross: "100", received: "80", accountId: bank } },
      completedOperationIds: [distribution.id],
    });
    expect(Object.keys(runtime.receipts)).toEqual([distribution.id]);
    expect(Object.isFrozen(runtime.receipts[distribution.id])).toBe(true);

    const replay = executeDomainOperation(result, configuration, distribution);
    expect(replay.facts).toEqual({});
    expect(replay.state).toBe(result.state);
    expect(replay.runtime).toBe(result.runtime);
    expect(JSON.stringify(before.state)).toBe(JSON.stringify(openingPlan().state));
    expect(before.runtime).toBeUndefined();
  };

  it("settles explicitly pre-tax principal as $80 cash and a $20 federal credit once", () => {
    const before = openingPlan(), configuration = plan("0");
    expectDistribution(before, configuration, executeDomainOperation(before, configuration, distribution));
  });

  it.each([
    ["nonzero recovered cent", "0.10", "100", "DOMAIN_INDIRECT_AFTER_TAX_UNSUPPORTED"],
    ["full-value distribution with positive basis", "0.01", "1000", "DOMAIN_INDIRECT_AFTER_TAX_UNSUPPORTED"],
    ["insufficient owned value", "0", "1000.01", "DOMAIN_RETIREMENT_OWNED_VALUE_REQUIRED"],
    ["negative basis", "-0.01", "100", "DOMAIN_RETIREMENT_BASIS_INVALID"],
    ["malformed basis", "unknown", "100", "DOMAIN_RETIREMENT_BASIS_INVALID"],
  ])("rejects %s without mutating opening state", (_label, basis, amount, code) => {
    const before = openingPlan();
    before.state.contingentPositions = { [position]: { positionId: domainId("position", position), quantity: quantity("5", SHARE), carryingValue: money("500", USD) } };
    const snapshot = JSON.stringify(before.state);
    expect(() => executeDomainOperation(before, plan(basis), { ...distribution, amount })).toThrow(rejection(code));
    expect(JSON.stringify(before.state)).toBe(snapshot);
    expect(before.runtime).toBeUndefined();
  });

  it("rejects a missing runtime basis entry without mutating state or recording a receipt", () => {
    const configuration = plan("0");
    const runtime = () => ({
      domainMechanics: {
        lots: { [position]: configuration.holdings[0]!.lots },
        basis: { [destination]: "0", [roth]: "0" },
        receipts: {},
      },
    });
    const before = { ...openingPlan(), runtime: runtime() };
    expect(() => executeDomainOperation(before, configuration, distribution)).toThrow(rejection("DOMAIN_RETIREMENT_BASIS_REQUIRED"));
    expect(JSON.stringify(before.state)).toBe(JSON.stringify(openingPlan().state));
    expect(before.runtime).toEqual(runtime());
  });

  it("requires explicit opening source basis even with no runtime basis map", () => {
    const source: DomainHolding = { id: position, accountId: wrapper, kind: "equity", lots: holding().lots };
    const before = openingPlan();
    expect(() => executeDomainOperation(before, input(source), distribution)).toThrow(rejection("DOMAIN_RETIREMENT_BASIS_REQUIRED"));
    expect(before.runtime).toBeUndefined();
  });

  it("includes committed after-tax contributions in source eligibility", () => {
    const before = openingPlan();
    before.state.contributions = { ...before.state.contributions, current: {
      id: "current", at: instant("2026-01-05T00:00:00.000Z"), personId: person, accountId: wrapper,
      character: "after_tax_401k", amount: money("0.01", USD), buckets: [],
    } };
    const snapshot = JSON.stringify(before.state);
    expect(() => executeDomainOperation(before, plan("0"), distribution)).toThrow(rejection("DOMAIN_INDIRECT_AFTER_TAX_UNSUPPORTED"));
    expect(JSON.stringify(before.state)).toBe(snapshot);
    expect(before.runtime).toBeUndefined();
  });

  it.each(["0.01", "0"])("rejects a missing source account without mutation with source basis $%s", basis => {
    const before = openingPlan();
    delete before.state.accounts[wrapper];
    const snapshot = JSON.stringify(before.state);
    expect(() => executeDomainOperation(before, plan(basis), distribution)).toThrow(rejection("DOMAIN_RETIREMENT_SOURCE_ACCOUNT_REQUIRED"));
    expect(JSON.stringify(before.state)).toBe(snapshot);
    expect(before.runtime).toBeUndefined();
  });

  it("rejects $0.01 in source basis before rounding its $0.001 allocation and leaves no replayable receipt (#310)", () => {
    const before = openingPlan(), configuration = plan("0.01");
    const original = { ...distribution, sourceRefs: ["compiler:canonical:Event:" + distribution.id] };
    const fairValue = before.state.positions[position]!.price.times(before.state.positions[position]!.quantity.amount);
    const fraction = decimal(original.amount).dividedBy(fairValue.amount, new RoundingPolicy(18, "half_even"));
    const allocatedBasis = money(configuration.holdings[0]!.afterTaxBasis!, USD).times(fraction);
    expect(allocatedBasis.equals(money("0.001", USD))).toBe(true);
    expect(allocatedBasis.round(new RoundingPolicy(2, "half_even")).equals(money("0", USD))).toBe(true);

    const stateSnapshot = JSON.stringify(before.state);
    const inputSnapshot = JSON.stringify({ configuration, original });
    const creditId = taxBalanceIds("US:FEDERAL", "2026").creditPositionId;
    for (const opening of [before, { ...before, runtime: { domainMechanics: {
      lots: { [position]: configuration.holdings[0]!.lots },
      basis: { [position]: "0.01" },
      receipts: {},
    } } }]) {
      const runtimeSnapshot = JSON.stringify(opening.runtime);
      const attempt = () => executeDomainOperation(opening, configuration, original);
      expect(attempt).toThrow(rejection("DOMAIN_INDIRECT_AFTER_TAX_UNSUPPORTED"));
      expect(attempt).toThrow(rejection("DOMAIN_INDIRECT_AFTER_TAX_UNSUPPORTED"));
      expect(() => executeDomainOperation(opening, configuration, operation("indirect_deposit", {
        id: id(11), linkedOperationId: original.id, destinationHoldingId: destination,
      }))).toThrow(rejection("DOMAIN_ROLLOVER_RECEIPT_REQUIRED"));
      expect(JSON.stringify(opening.runtime)).toBe(runtimeSnapshot);
    }
    expect(JSON.stringify(before.state)).toBe(stateSnapshot);
    expect(JSON.stringify({ configuration, original })).toBe(inputSnapshot);
    expect(before.state.positions[creditId]).toBeUndefined();
    expect(before.state.accounts[bank]!.cash.equals(money("10000", USD))).toBe(true);
    expect(before.state.identities.postedTransactionIds).toHaveLength(0);
    expect(before.state.identities.recognitionIds).toHaveLength(0);
  });
});

describe("D1-B independent financial effects (opening bank 10000, wrapper 0, holding 1000)", () => {
  it.each([
    ["2024-01-01", { longTermGains: "450" }], ["2025-01-10", { shortTermGains: "450" }],
  ])("sells five units with basis 300, recognizes correct holding-period gain, and preserves wrapper cash (%s)", (acquired, tax) => {
    const before = opening(), result = executeDomainOperation(before, input(holding("equity", acquired as string)), operation("sale", { amount: "750", quantity: "5" }));
    expect(amounts(result)).toEqual({ bank: "10000", wrapper: "750", units: "5", carrying: "500", netWorth: "11250" });
    expect(taxes(result)).toEqual(tax); expect(statements(result)).toEqual({ income: "0", expense: "0", gain: "250", loss: "0" }); balanced(result);
    expect(before.state.positions[position]!.quantity.amount.toString()).toBe("10");
    expect(netWorth(before)).toBe("11000");
  });
  it.each(["ordinary_dividend", "qualified_dividend", "interest"] as const)("recognizes %s once, settles 100 in wrapper cash, and leaves checking untouched", kind => {
    const result = executeDomainOperation(opening(), input(), operation(kind));
    expect(amounts(result)).toEqual({ bank: "10000", wrapper: "100", units: "10", carrying: "1000", netWorth: "11100" });
    expect(taxes(result)).toEqual({ [kind === "interest" ? "taxableInterest" : kind === "qualified_dividend" ? "qualifiedDividends" : "ordinaryDividends"]: "100" });
    expect(statements(result)).toEqual({ income: "100", expense: "0", gain: "0", loss: "0" }); balanced(result);
  });
  it.each(["ordinary", "qualified"] as const)("reinvests a %s dividend as linked income and purchase with no bank funding", dividendCharacter => {
    const result = executeDomainOperation(opening(), input(), operation("reinvest_dividend", { quantity: "1", dividendCharacter }));
    expect(amounts(result)).toEqual({ bank: "10000", wrapper: "0", units: "11", carrying: "1100", netWorth: "11100" });
    expect(taxes(result)).toEqual({ [dividendCharacter === "ordinary" ? "ordinaryDividends" : "qualifiedDividends"]: "100" });
    expect(result.facts.transactions).toHaveLength(2); expect(statements(result).income).toBe("100"); balanced(result);
  });
  it.each(["conversion", "direct_rollover", "mixed_rollover"] as const)("moves 500 of retirement value with pro-rata basis 100 (%s), without changing contribution state or bank cash", kind => {
    const before = opening(), result = executeDomainOperation(before, input(), operation(kind, { amount: "500", destinationHoldingId: destination, rothHoldingId: roth }));
    expect(amounts(result)).toEqual({ bank: "10000", wrapper: "0", units: "5", carrying: "500", netWorth: "11000" });
    expect(result.state.positions[destination]!.carryingValue.amount.toString()).toBe(kind === "mixed_rollover" ? "400" : "500");
    expect(result.state.positions[roth]!.carryingValue.amount.toString()).toBe(kind === "mixed_rollover" ? "100" : "0");
    expect(taxes(result)).toEqual(kind === "conversion" ? { traditionalDistributions: "400" } : {});
    expect(result.runtime?.domainMechanics).toMatchObject({ basis: {
      [position]: "100", [destination]: kind === "conversion" ? "500" : kind === "direct_rollover" ? "100" : "0",
      [roth]: kind === "mixed_rollover" ? "100" : "0",
    } });
    expect(result.state.contributions).toEqual(before.state.contributions); expect(statements(result)).toEqual({ income: "0", expense: "0", gain: "0", loss: "0" }); balanced(result);
  });
  it("attributes an unfunded replacement to the deposit and linked distribution without posting it", () => {
    const replacement = id(70);
    const original = operation("indirect_distribution", { amount:"1000",cashAccountId: bank });
    const deposit = operation("indirect_deposit", {id:id(11), linkedOperationId:original.id, amount:"1000",
      replacementAmount:"200",sourceAccountId:replacement,destinationHoldingId:destination});
    const configuration = {...input({...holding(),afterTaxBasis:"0"}), operations:[original,deposit]};
    const before = opening();
    const initial = {...before, state:{...before.state,accounts:{...before.state.accounts,
      [replacement]:{...before.state.accounts[bank]!,id:domainId("account",replacement),cash:money("199.99",USD)}}}};
    const receipt = executeDomainOperation(initial,configuration,original);
    const snapshot = JSON.stringify(receipt);
    for (const [amount,replacementAmount,fieldPath,reason] of [
      ["0","0","operationAmount","positive"],["1000.01","200","operationAmount","gross distribution"],
      ["1000","-0.01","replacementCash","negative"],["1000","1000.01","replacementCash","exceeds"],
      ["1000","199.99","replacementCash","do not cover"],
    ] as const) {
      expect(() => executeDomainOperation(receipt,configuration,{...deposit,amount,replacementAmount})).toThrow(expect.objectContaining({
        issues:[expect.objectContaining({code:"DOMAIN_ROLLOVER_DEPOSIT_INVALID",fieldPath,requirement:expect.stringContaining(reason)})]
      }));
    }
    expect(() => executeDomainOperation(receipt,configuration,deposit)).toThrow(expect.objectContaining({
      issues:[expect.objectContaining({code:"DOMAIN_INSUFFICIENT_CASH",entityId:deposit.id,fieldPath:"operationFunding",
        relatedIds:expect.arrayContaining([original.id,bank,replacement,position,destination])})]
    }));
    expect(JSON.stringify(receipt)).toBe(snapshot);
  });
  it("preserves 20% withholding as a credit and redeposits gross principal using explicit replacement cash", () => {
    const configuration = input({ ...holding(), afterTaxBasis: "0" }), before = opening();
    const receipt = executeDomainOperation(before, configuration, operation("indirect_distribution", { amount: "1000", cashAccountId: bank }));
    expect(receipt.state.accounts[bank]!.cash.amount.toString()).toBe("10800");
    expect(receipt.state.positions[position]!.carryingValue.amount.toString()).toBe("0");
    expect(Object.values(receipt.state.positions).filter(item => item.carryingValue.amount.toString() === "200")).toHaveLength(1);
    expect(netWorth(receipt)).toBe("11000"); expect(taxes(receipt)).toEqual({ traditionalDistributions: "1000" }); balanced(receipt);
    const deposit = executeDomainOperation(receipt, configuration, operation("indirect_deposit", { id: id(11), at: "2026-03-01T00:00:00.000Z", amount: "1000", linkedOperationId: id(10), cashAccountId: bank, sourceAccountId: bank, replacementAmount: "200", destinationHoldingId: destination }));
    expect(deposit.state.accounts[bank]!.cash.amount.toString()).toBe("9800");
    expect(deposit.state.positions[destination]!.carryingValue.amount.toString()).toBe("1000");
    expect(netWorth(deposit)).toBe("11000"); expect(taxes(deposit)).toEqual({ traditionalDistributions: "-1000" });
    expect(deposit.facts.resolvedTaxDiagnosticSourceIds).toEqual([id(10)]); balanced(deposit);
    expect(deposit.state.contributions).toEqual(before.state.contributions);
  });
  it("keeps unreplaced indirect principal taxable and marks additional-tax coverage incomplete", () => {
    const configuration = input({ ...holding(), afterTaxBasis: "0" });
    const receipt = executeDomainOperation(opening(), configuration, operation("indirect_distribution", { amount: "1000", cashAccountId: bank }));
    const deposit = executeDomainOperation(receipt, configuration, operation("indirect_deposit", { id: id(11), amount: "800", linkedOperationId: id(10), destinationHoldingId: destination }));
    expect(deposit.state.accounts[bank]!.cash.amount.toString()).toBe("10000"); expect(netWorth(deposit)).toBe("11000");
    expect(taxes(deposit)).toEqual({ traditionalDistributions: "-800" }); expect(deposit.facts.taxDiagnostics?.[0]?.category).toBe("early_distribution_additional_tax"); balanced(deposit);
  });
  it("does not move late rollover cash or erase the original distribution", () => {
    const configuration = input({ ...holding(), afterTaxBasis: "0" });
    const receipt = executeDomainOperation(opening(), configuration, operation("indirect_distribution", { amount: "1000", cashAccountId: bank }));
    const result = executeDomainOperation(receipt, configuration, operation("indirect_deposit", { id: id(11), at: "2026-03-12T00:00:00.000Z", amount: "1000", linkedOperationId: id(10), destinationHoldingId: destination, sourceAccountId: bank, replacementAmount: "200" }));
    expect(amounts(result)).toEqual(amounts(receipt)); expect(result.facts.transactions).toHaveLength(0); expect(result.facts.taxDiagnostics?.[0]?.category).toBe("rollover_deadline");
    expect(result.facts.resolvedTaxDiagnosticSourceIds).toEqual([id(10)]);
  });
  it("credits monthly APY interest without floating-point money", () => {
    const result = executeDomainOperation(opening(), input(), operation("cash_interest", { cashAccountId: bank, amount: "0", annualEffectiveRate: "0.126825030131969720661201" }));
    expect(amounts(result)).toEqual({ bank: "10100", wrapper: "0", units: "10", carrying: "1000", netWorth: "11100" });
    expect(taxes(result)).toEqual({ taxableInterest: "100" }); expect(statements(result).income).toBe("100"); balanced(result);
  });
  it("repays a bill's 980 principal and recognizes only 20 Treasury interest at 1000 maturity", () => {
    const before = opening(); before.state.positions[position] = { ...before.state.positions[position]!, quantity: quantity("1", SHARE), price: money("980", USD), carryingValue: money("980", USD) };
    const result = executeDomainOperation(before, input({ ...holding("treasury_bill"), lots: [{ id: "bill", acquired: "2026-01-01", quantity: "1", basis: "980" }] }), operation("maturity", { amount: "1000", cashAccountId: bank }));
    expect(netWorth(before)).toBe("10980"); expect(amounts(result)).toEqual({ bank: "11000", wrapper: "0", units: "0", carrying: "0", netWorth: "11000" });
    expect(taxes(result)).toEqual({ taxableInterest: "20" }); expect(result.facts.taxEconomics?.[0]?.exemptStateLocalInterest?.amount.toString()).toBe("20"); expect(statements(result).income).toBe("20"); balanced(result);
  });
  it.each(["treasury_note", "treasury_bond", "cd"] as const)("recognizes a 50 coupon/credit and returns 1000 principal with no second income (%s)", kind => {
    const configuration = input(holding(kind)), coupon = executeDomainOperation(opening(), configuration, operation(kind === "cd" ? "interest" : "treasury_interest", { amount: "50" }));
    const result = executeDomainOperation(coupon, configuration, operation("maturity", { id: id(11), amount: "1000", cashAccountId: bank }));
    expect(amounts(result)).toEqual({ bank: "11000", wrapper: "50", units: "0", carrying: "0", netWorth: "11050" });
    expect(taxes(coupon)).toEqual({ taxableInterest: "50" }); expect(taxes(result)).toEqual({});
    expect(coupon.facts.taxEconomics?.[0]?.exemptStateLocalInterest?.amount.toString()).toBe(kind === "cd" ? undefined : "50");
    expect(statements(result).income).toBe("0"); balanced(coupon); balanced(result);
  });
  it("buys and sells spot crypto with wallet-local lot basis and short-term gain", () => {
    const configuration = input(holding("crypto", "2025-12-01", "1000")), before = opening();
    const bought = executeDomainOperation(before, configuration, operation("purchase", { amount: "200", quantity: "2", cashAccountId: bank }));
    expect(amounts(bought)).toEqual({ bank: "9800", wrapper: "0", units: "12", carrying: "1200", netWorth: "11000" }); expect(taxes(bought)).toEqual({});
    const sold = executeDomainOperation(bought, configuration, operation("sale", { id: id(11), amount: "300", quantity: "2" }));
    expect(amounts(sold)).toEqual({ bank: "9800", wrapper: "300", units: "10", carrying: "1000", netWorth: "11100" });
    expect(taxes(sold)).toEqual({ shortTermGains: "100" }); balanced(bought); balanced(sold);
  });
  it.each(["sale", "call_expiration"] as const)("closes long calls with a capitalized premium and capital gain/loss (%s)", kind => {
    const configuration = input({ ...holding("long_equity_call", "2025-12-01", "1000"), expiration: "2026-01-10", strike: "10", multiplier: "100", underlyingId: destination });
    const result = executeDomainOperation(opening(), configuration, operation(kind, { amount: kind === "sale" ? "1200" : "0", quantity: "10" }));
    expect(amounts(result)).toEqual({ bank: "10000", wrapper: kind === "sale" ? "1200" : "0", units: "0", carrying: "0", netWorth: kind === "sale" ? "11200" : "10000" });
    expect(taxes(result)).toEqual({ shortTermGains: kind === "sale" ? "200" : "-1000" }); balanced(result);
  });
  it("exercises one call: 100 shares have 1100 basis, premium is carried into stock, no call gain recognized", () => {
    const configuration = input({ ...holding("long_equity_call", "2025-12-01", "1000"), expiration: "2026-02-01", strike: "10", multiplier: "100", underlyingId: destination });
    const result = executeDomainOperation(opening(), configuration, operation("call_exercise", { amount: "1000", quantity: "1", cashAccountId: bank }));
    expect(amounts(result)).toEqual({ bank: "9000", wrapper: "0", units: "9", carrying: "900", netWorth: "11000" });
    expect(result.state.positions[destination]!.quantity.amount.toString()).toBe("100"); expect(result.state.positions[destination]!.carryingValue.amount.toString()).toBe("1100");
    expect(taxes(result)).toEqual({}); expect(statements(result)).toEqual({ income: "0", expense: "0", gain: "0", loss: "0" }); balanced(result);
  });
  it("pays a 50 insurance expense and receives one excluded 100000 death benefit, without earned income", () => {
    const paid = executeDomainOperation(opening(), input(), operation("insurance_premium", { amount: "50", cashAccountId: bank }));
    expect(paid.state.accounts[bank]!.cash.amount.toString()).toBe("9950"); expect(statements(paid).expense).toBe("50"); expect(taxes(paid)).toEqual({});
    const terms = operation("death_benefit", { id: id(11), amount: "100000", cashAccountId: bank });
    const result = executeDomainOperation(paid, input(), terms);
    expect(amounts(result)).toEqual({ bank: "109950", wrapper: "0", units: "10", carrying: "1000", netWorth: "110950" }); expect(taxes(result)).toEqual({}); expect(statements(result).income).toBe("100000");
    expect(result.facts.taxEconomics?.[0]?.excludedFederalTermLifeBenefit?.amount.toString()).toBe("100000");
    expect(result.facts.taxDiagnostics?.[0]?.category).toBe("term_life_state_exclusion");
    const replay = executeDomainOperation(result, input(), terms); expect(netWorth(replay)).toBe("110950"); expect(replay.facts.transactions).toBeUndefined(); balanced(paid); balanced(result);
  });
  it.each(["crypto", "long_equity_call", "treasury_bill", "cd"] as const)("rejects wrapper-funded %s purchases atomically", kind => {
    const before = opening();
    expect(() => executeDomainOperation(before, input(holding(kind)), operation("purchase", { cashAccountId: wrapper, quantity: "1" }))).toThrow();
    expect(netWorth(before)).toBe("11000"); expect(before.state.identities.postedTransactionIds).toHaveLength(0);
  });
  it("rejects unavailable/contingent units, invalid lot selection and an inferred household sale destination", () => {
    const before = opening();
    for (const terms of [{ quantity: "11" }, { quantity: "1", lotIds: ["another-wallet"] }, { quantity: "1", cashAccountId: bank }]) expect(() => executeDomainOperation(before, input(), operation("sale", terms))).toThrow();
    expect(netWorth(before)).toBe("11000"); expect(before.state.identities.postedTransactionIds).toHaveLength(0);
  });
  it("cannot roll over contingent employer value excluded from the owned source", () => {
    const before = opening();
    before.state.positions[position] = { ...before.state.positions[position]!, quantity: quantity("5", SHARE), carryingValue: money("500", USD) };
    before.state.contingentPositions = { [position]: { positionId: domainId("position", position), quantity: quantity("5", SHARE), carryingValue: money("500", USD) } };
    for (const kind of ["conversion", "direct_rollover"] as const) expect(() => executeDomainOperation(before, input(), operation(kind, { amount: "600", destinationHoldingId: destination }))).toThrow("owned and vested");
    expect(before.state.positions[position]!.carryingValue.amount.toString()).toBe("500"); expect(before.state.contingentPositions[position]!.carryingValue.amount.toString()).toBe("500"); expect(netWorth(before)).toBe("10500");
    expect(before.state.contributions!["prior-ytd"]!.amount.amount.toString()).toBe("5000");
  });
  it("identifies holding period across calendar years and leap years", () => {
    expect(longTermHolding("2025-01-10", "2026-01-10")).toBe(false);
    expect(longTermHolding("2025-01-10", "2026-01-11")).toBe(true);
    expect(longTermHolding("2024-02-29", "2025-03-01")).toBe(true);
  });
  it.each([["200", "500", "7.5", "1500", "450"], ["50", "500", "0", "0", "300"]] as const)("moves fair value at price %s while preserving book balances and owned net worth", (price, amount, remaining, ownedValue, taxable) => {
    const before = opening(); before.state.positions[position] = { ...before.state.positions[position]!, price: money(price, USD) };
    const result = executeDomainOperation(before, input(), operation("conversion", { amount, destinationHoldingId: destination }));
    expect(result.state.positions[position]!.quantity.amount.toString()).toBe(remaining);
    expect(result.state.positions[position]!.price.times(result.state.positions[position]!.quantity.amount).amount.toString()).toBe(ownedValue);
    expect(result.state.positions[destination]!.price.times(result.state.positions[destination]!.quantity.amount).amount.toString()).toBe(amount);
    expect(netWorth(result)).toBe(netWorth(before)); expect(taxes(result)).toEqual({ traditionalDistributions: taxable });
    expect(statements(result)).toEqual({ income: "0", expense: "0", gain: "0", loss: "0" });
    expect(result.state.contributions).toEqual(before.state.contributions); balanced(result);
  });
  it.each([["after_tax_401k", undefined, "200"], ["roth_401k", undefined, "200"], ["traditional_401k", undefined, "0"], ["traditional_ira", "50", "150"], ["traditional_ira", "200", "0"]] as const)("updates previously taxed basis from committed %s facts once", (character, deduction, expectedBasis) => {
    const before = opening();
    before.state.contributions = { ...before.state.contributions, current: { id: "current", at: instant("2026-01-05T00:00:00.000Z"), personId: person, accountId: wrapper, character, amount: money("200", USD), buckets: [], ...(deduction === undefined ? {} : { eligibleDeduction: money(deduction, USD) }) } };
    // Owned current position includes the earlier funded contribution; opening basis is zero.
    const configuration = input({ ...holding(), afterTaxBasis: "0" });
    const result = executeDomainOperation(before, configuration, operation("conversion", { amount: "1000", destinationHoldingId: destination }));
    expect(taxes(result)).toEqual({ traditionalDistributions: money("1000", USD).minus(money(expectedBasis, USD)).amount.toString() });
    expect(result.state.contributions).toEqual(before.state.contributions);
    const replay = executeDomainOperation(result, configuration, operation("conversion", { amount: "1000", destinationHoldingId: destination }));
    expect(replay.runtime).toEqual(result.runtime); balanced(result);
  });
  it("permits a partial transfer within owned value despite contingent employer units", () => {
    const before = opening();
    before.state.contingentPositions = { [position]: { positionId: domainId("position", position), quantity: quantity("5", SHARE), carryingValue: money("500", USD) } };
    const result = executeDomainOperation(before, input(), operation("direct_rollover", { amount: "500", destinationHoldingId: destination }));
    expect(result.state.positions[position]!.quantity.amount.toString()).toBe("5");
    expect(result.state.contingentPositions).toEqual(before.state.contingentPositions); expect(netWorth(result)).toBe("11000");
    expect(taxes(result)).toEqual({}); balanced(result);
  });
  it("declares proceeds as production and real funding/balance reads as consumption", () => {
    expect(domainCashAccesses(input(), operation("ordinary_dividend"))).toEqual([{ kind: "account_cash", accountId: wrapper, mode: "produce" }]);
    expect(domainCashAccesses(input(), operation("purchase", { cashAccountId: bank }))).toEqual([{ kind: "account_cash", accountId: bank, mode: "consume" }]);
    expect(domainCashAccesses(input(), operation("cash_interest", { cashAccountId: bank }))).toEqual([{ kind: "account_cash", accountId: bank, mode: "consume" }]);
    expect(domainCashAccesses(input(), operation("conversion", { destinationHoldingId: destination }))).toEqual([]);
  });
  it("keeps missing IRA deduction facts scoped to retirement movement rather than unrelated bank interest", () => {
    const before = opening();
    before.state.contributions = { ira: { id: "ira", at: instant("2026-01-05T00:00:00.000Z"), personId: person, accountId: wrapper, character: "traditional_ira", amount: money("200", USD), buckets: [] } };
    const interest = executeDomainOperation(before, input(), operation("cash_interest", { cashAccountId: bank, amount: "0", annualEffectiveRate: "0.126825030131969720661201" }));
    expect(interest.state.accounts[bank]!.cash.amount.toString()).toBe("10100");
    expect(() => executeDomainOperation(before, input(), operation("direct_rollover", { amount: "1000", destinationHoldingId: destination }))).toThrow("Authoritative IRA deduction facts");
    expect(before.state.positions[position]!.quantity.amount.toString()).toBe("10");
  });
});
