import type { JsonObject } from "../../src/application/personalMvp.js";
export const choices = [
  ["purchase", "Buy spot crypto / long call"], ["sale", "Sell investment"],
  ["ordinary_dividend", "Ordinary dividend"], ["qualified_dividend", "Qualified dividend (eligibility established)"],
  ["interest", "Investment interest distribution"], ["reinvest_dividend", "Reinvest dividend"], ["call_exercise", "Exercise long equity call"],
  ["conversion", "Direct in-plan Roth conversion"], ["direct_rollover", "Direct rollover / trustee transfer"],
  ["mixed_rollover", "Split pre-tax / after-tax direct rollover"], ["indirect_distribution", "Receive eligible plan distribution (20% withholding)"],
  ["indirect_deposit", "Complete 60-day plan-to-IRA rollover"], ["refinance", "Refinance fixed mortgage"],
  ["mortgage_extra", "Schedule mortgage extra principal"],
] as const;

export function activityChoices(scope:"investment"|"mortgage",holding?:JsonObject,account?:JsonObject) {
  const fixedIncome = ["tips", "series_ee", "treasury_bill", "treasury_note", "treasury_bond", "cd"].includes(String(holding?.instrument_subtype));
  const available = choices.filter(([value]) => {
    if (scope === "mortgage") return ["mortgage_extra", "refinance"].includes(value);
    if (!holding || fixedIncome || ["mortgage_extra", "refinance"].includes(value)) return false;
    if (account?.account_type === "taxable_brokerage") {
      if (["conversion", "direct_rollover", "mixed_rollover", "indirect_distribution", "indirect_deposit"].includes(value)) return false;
      if (value === "purchase") return holding.investment_type === "crypto" || holding.instrument_subtype === "long_equity_call";
      if (value === "call_exercise") return holding.instrument_subtype === "long_equity_call";
      if (["ordinary_dividend", "qualified_dividend", "reinvest_dividend"].includes(value)) return ["equity", "fund"].includes(String(holding.investment_type));
      return value === "sale" || value === "interest";
    }
    return account?.account_type === "traditional_401k" ? ["conversion", "direct_rollover", "mixed_rollover", "indirect_distribution", "indirect_deposit"].includes(value)
      : ["traditional_ira", "roth_401k"].includes(String(account?.account_type)) && value === "direct_rollover";
  });
  return {available,fixedIncome};
}
