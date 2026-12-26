import { addPersonalObject } from "../../../../../src/application/personalMvp.js";
import { compileHouseholdKernelForRun } from "../../../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../../../src/application/interactiveForecast.js";
import { createRunContext, runId, scenarioId } from "../../../../../src/simulation/run.js";
import { USD } from "../../../../../src/values/index.js";
import { uuid } from "../../medicareBank/scenario.js";
import { installPension, installSocialSecurity } from "./benefits.js";
import { installDebt } from "./debt.js";
import { at, draft, family, horizon, installBank, meter, request, start } from "./household.js";
import { installTreasury } from "./treasury.js";

export const expenseId = uuid(8741);
export type ScenarioOptions = NonNullable<Parameters<typeof installTreasury>[3]> & {
  readonly months?: number;
  readonly treasury?: boolean;
  readonly ssa?: boolean;
  readonly zeroSsa?: boolean;
  readonly expense?: "same_day" | "before" | "unordered";
  readonly measure?: boolean;
  readonly pensionFrontiers?: boolean;
  readonly debt?: Parameters<typeof installDebt>[4];
};

export function scenario(key: string, identity: string, options: ScenarioOptions = {}) {
  const months = options.months ?? 1;
  const { periods, end } = horizon(months);
  const runContext = createRunContext({ runId: runId(identity), scenarioId: scenarioId(family.scenario),
    asOf: at(end), dataCutoff: at(end), simulationStart: at(start), simulationEnd: at(end), baseCurrency: USD });
  const work = meter(options.measure ?? false);
  const bank = installBank(key, identity, work);
  const pension = installPension(key, identity, months, bank, work, options.pensionFrontiers);
  const ssa = options.ssa === false ? undefined : installSocialSecurity(identity, months, options.zeroSsa);
  const treasury = options.treasury === false ? undefined : installTreasury(key, bank, work, options);
  let model = draft("421.19", options.debt === "low_cash" ? "12.06" : "42.06");
  const debt = options.debt === undefined ? undefined : installDebt(key, runContext, model, work, options.debt);
  if (debt !== undefined) model = debt.model;
  if (treasury !== undefined) model = treasury.holdings(model);
  if (options.expense !== undefined) model = addPersonalObject(model, "Expense", expenseId, {
    owner_id: family.household, category: "Cedar essential bill", amount: "1300.00", frequency: "monthly",
    start_date: options.expense === "before" ? "2026-01-22" : "2026-01-23",
    end_date: "2026-01-31", payment_account_id: family.checking,
  });
  const message = request(model, months, identity, {
    ...debt?.selection,
    benefitSources: { pension: [pension.selection], ...(ssa === undefined ? {} : { ssa: ssa.ssa }) },
    ...(treasury === undefined ? {} : { fixedIncomeSources: treasury.selections }),
    ...(options.expense === undefined ? {} : { contentionPolicy: {
      id: "cedar-same-instant-bank", version: "1",
      rules: options.expense === "unordered" ? [] : [{ before: "fixed_income:occurrence", after: "cash_expense_settlement" }],
    } }),
  });
  return { message, model, periods, runContext, bank, pension, ssa, treasury, debt, work,
    compile(compiler = message.request.compiler) {
      const compiled = compileHouseholdKernelForRun(model, compiler, runContext);
      if (compiled.status !== "compiled")
        throw new Error(compiled.diagnostics.map(row => `${row.code}: ${row.message}`).join("\n"));
      return compiled.value;
    },
    withCompiler(compiler: typeof message.request.compiler) {
      const forecast = { ...message.request, compiler };
      return { ...message, request: forecast, fingerprint: calculationFingerprint("baseline_forecast", model, forecast) };
    },
  };
}
