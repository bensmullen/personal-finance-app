import { describe, expect, it } from "vitest";
import {
  addPersonalObject,
  comparePersonalCashFlowPlans,
  comparePersonalScenarios,
  createEmptyPersonalDraft,
  createGuidedSetupDraft,
  createSyntheticPersonalDraft,
  deletePersonalObject,
  exportPersonalModelJson,
  getCurrentPosition,
  importPersonalModelJson,
  isForecastStartDate,
  patchPersonalObject,
  runPersonalForecast,
  resolvePersonalSessionSettings,
  sessionSettingsFromHorizon,
  validatePersonalDraft,
} from "../src/application/index.js";

const ID = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
const request = (
  scope: "cash_flow" | "investments" | "liabilities" = "cash_flow",
) =>
  ({
    scope,
    baseCurrency: "USD",
    asOf: "2026-01-01",
    dataCutoff: "2026-01-01",
    simulationStart: "2026-01-01",
    simulationEnd: "2026-04-01",
    months: 3,
    sameInstantCashFlowOrder: "income_before_expense",
  }) as const;

describe("Personal-MVP application facade", () => {
  it("creates and edits immutable drafts with canonical IDs and defaults", () => {
    const empty = createEmptyPersonalDraft(ID);
    const added = addPersonalObject(empty, "Account", ID, {
      name: "Cash",
      account_type: "checking",
    });
    const account = added.objects.Account?.[0] as Record<string, unknown>;
    expect(Object.isFrozen(added)).toBe(true);
    expect(empty.objects.Account).toEqual([]);
    expect(account.account_id).toBe(ID.toLowerCase());
    expect(account.currency).toBe("USD");
    expect(account.opening_balance).toBe("0.0000");
    expect(account).not.toHaveProperty("current_balance");
    const patched = patchPersonalObject(added, "Account", ID, {
      name: "Daily cash",
      current_balance: "999",
      account_id: "bad",
    });
    expect((patched.objects.Account?.[0] as Record<string, unknown>).name).toBe(
      "Daily cash",
    );
    expect(
      patched.objects.Account?.[0] as Record<string, unknown>,
    ).not.toHaveProperty("current_balance");
    expect(account.name).toBe("Cash");
  });

  it("allows a missing immutable creation field once and never overwrites it", () => {
    const added = addPersonalObject(
      createEmptyPersonalDraft(ID),
      "Household",
      ID,
      { name: "Example" },
    );
    const initialized = patchPersonalObject(added, "Household", ID, {
      formation_date: "2026-01-01",
    });
    const unchanged = patchPersonalObject(initialized, "Household", ID, {
      formation_date: "2027-01-01",
    });
    expect(
      (unchanged.objects.Household?.[0] as Record<string, unknown>)
        .formation_date,
    ).toBe("2026-01-01");
  });

  it("blocks referenced deletion without cascading", () => {
    const model = createSyntheticPersonalDraft();
    const person = model.objects.Person?.[0] as Record<string, string>;
    const result = deletePersonalObject(model, "Person", person.person_id!);
    expect(result.deleted).toBe(false);
    expect(result.draft).toBe(model);
    expect(result.referringRecords).toEqual(expect.arrayContaining([
      { type: "Household", id: (model.objects.Household![0] as Record<string,string>).household_id },
      { type: "Income", id: (model.objects.Income![0] as Record<string,string>).income_id },
    ]));
    expect(result.references.some((path) => path.includes("Household"))).toBe(
      true,
    );
  });

  it("retains exact financial text and rejects number authority", () => {
    const model = createSyntheticPersonalDraft();
    expect(validatePersonalDraft(model)).toEqual([]);
    const expense = model.objects.Expense?.[0] as Record<string, string>;
    const exact = patchPersonalObject(model, "Expense", expense.expense_id!, {
      amount: "4200.1250",
    });
    expect((exact.objects.Expense?.[0] as Record<string, unknown>).amount).toBe(
      "4200.1250",
    );
    const invalid = patchPersonalObject(model, "Expense", expense.expense_id!, {
      amount: 4200,
    });
    expect(validatePersonalDraft(invalid)).toContainEqual(
      expect.objectContaining({
        field: "amount",
        message: expect.stringContaining("exact decimal string"),
      }),
    );
  });

  it("preserves unknown collections and unexposed fields across import-edit-export", () => {
    const base = createSyntheticPersonalDraft();
    const serialized = JSON.parse(exportPersonalModelJson(base)) as {
      objects: Record<string, unknown[]>;
    };
    serialized.objects.Custom = [
      { exact_text: "1.2300", future_field: { enabled: true } },
    ];
    (
      serialized.objects.Income![0] as Record<string, unknown>
    ).future_income_field = "preserved";
    const imported = importPersonalModelJson(JSON.stringify(serialized));
    const income = imported.objects.Income?.[0] as Record<string, string>;
    const edited = patchPersonalObject(imported, "Income", income.income_id!, {
      source: "Updated example salary",
    });
    const roundTrip = importPersonalModelJson(exportPersonalModelJson(edited));
    expect(roundTrip.objects.Custom).toEqual(serialized.objects.Custom);
    expect(
      (roundTrip.objects.Income?.[0] as Record<string, unknown>)
        .future_income_field,
    ).toBe("preserved");
  });

  it("capability-gates non-executable scopes rather than consolidating slices", () => {
    const model = createSyntheticPersonalDraft();
    const investments = runPersonalForecast(model, request("investments"));
    const liabilities = runPersonalForecast(model, request("liabilities"));
    expect(investments).toEqual(expect.objectContaining({ scope: "investments", status: "unavailable" }));
    expect(liabilities).toEqual(expect.objectContaining({ scope: "liabilities", status: "unavailable" }));
    expect(investments.diagnostics[0]).toEqual(expect.objectContaining({ code: "INVESTMENT_EXECUTION_OWNER_REQUIRED", capability: "investment_forecast" }));
    expect(liabilities.diagnostics[0]).toEqual(expect.objectContaining({ code: "LIABILITY_EXECUTION_OWNER_REQUIRED", capability: "liability_forecast" }));
  });

  it("does not aggregate a mixed-currency current position without FX semantics", () => {
    let model = createEmptyPersonalDraft(
      "10000000-0000-4000-8000-000000000001",
    );
    model = addPersonalObject(
      model,
      "Household",
      "10000000-0000-4000-8000-000000000010",
      {
        name: "Example",
        formation_date: "2020-01-01",
        members: ["10000000-0000-4000-8000-000000000011"],
      },
    );
    model = addPersonalObject(
      model,
      "Person",
      "10000000-0000-4000-8000-000000000011",
      {
        household_id: "10000000-0000-4000-8000-000000000010",
      },
    );
    model = addPersonalObject(
      model,
      "Account",
      "10000000-0000-4000-8000-000000000002",
      {
        name: "USD cash",
        account_type: "checking",
        currency: "USD",
        owner_id: "10000000-0000-4000-8000-000000000011",
        opening_date: "2020-01-01",
        opening_balance: "100.00",
      },
    );
    model = addPersonalObject(
      model,
      "Account",
      "10000000-0000-4000-8000-000000000003",
      {
        name: "EUR cash",
        account_type: "checking",
        currency: "EUR",
        owner_id: "10000000-0000-4000-8000-000000000011",
        opening_date: "2020-01-01",
        opening_balance: "100.00",
      },
    );

    const position = getCurrentPosition(model, { baseCurrency: "USD", asOf: "2026-01-01" });
    expect(position.cash).toBeUndefined();
    expect(position.assets).toBeUndefined();
    expect(position.netWorth).toBeUndefined();
    expect(
      position.unavailable.some((message) =>
        message.includes("does not perform FX"),
      ),
    ).toBe(true);
  });

  it("uses the same job-change salary in the current position and cash-flow forecast", () => {
    const baseline = createSyntheticPersonalDraft();
    const income = baseline.objects.Income![0] as Record<string, string>;
    const scenario = baseline.objects.Scenario![0] as Record<string, string>;
    const eventId = "90000000-0000-4000-8000-000000000023";
    const withEvent = { ...baseline, objects: { ...baseline.objects, Event: [{
      event_id: eventId, name: "Synthetic job change", event_type: "job_change", start_date: "2026-01-01",
      scenario_id: scenario.scenario_id!, trigger_type: "scheduled",
      effect_ids: [], dependencies: [], enabled: true,
    }] } };
    const withScenario = patchPersonalObject(withEvent, "Scenario", scenario.scenario_id!, { event_ids: [eventId] });
    const model = patchPersonalObject(withScenario, "Income", income.income_id!, {
      related_event_id: eventId,
    });
    const position = getCurrentPosition(model, request());
    const forecast = runPersonalForecast(model, request());
    expect(forecast.status, JSON.stringify(forecast.diagnostics)).toBe("completed");
    if (forecast.scope !== "cash_flow" || forecast.status === "unavailable") throw new Error("expected cash-flow forecast");
    expect(position.monthlyIncome?.exact).toBe("6000");
    expect(position.monthlyCashFlow?.exact).toBe("1800");
    expect(position.cash?.exact).toBe("5000");
    expect(forecast.points[0]?.income.exact).toBe(position.monthlyIncome?.exact);

    // Income type is immutable in the editor. Author the adverse source as
    // a pension so the existing job-change relationship is actually tested.
    const pension = { ...model, objects: { ...model.objects, Income: [{
      ...model.objects.Income![0] as Record<string, string>, income_type: "pension",
    }] } };
    const unsupported = getCurrentPosition(pension, request());
    expect(unsupported.monthlyIncome).toBeUndefined();
    expect(unsupported.cash?.exact).toBe("5000");
    expect(unsupported.monthlySpending?.exact).toBe("4200");
    expect(unsupported.diagnostics).toContainEqual(expect.objectContaining({ code: "SALARY_ACTIVATION_BINDING_INVALID" }));
    expect(runPersonalForecast(pension, request()).status).toBe("unavailable");
  });

  it("executes only plain monthly fixed streams and never silently zeroes authored behavior", () => {
    const model = createSyntheticPersonalDraft();
    expect(runPersonalForecast(model, request()).status).toBe("completed");

    const income = model.objects.Income?.[0] as Record<string, string>;
    const incomeGrowth = patchPersonalObject(
      model,
      "Income",
      income.income_id!,
      {
        growth_model_id: "11111111-1111-4111-8111-111111111111",
      },
    );
    expect(runPersonalForecast(incomeGrowth, request())).toEqual(
      expect.objectContaining({
        status: "unavailable",
        message: expect.stringContaining("growth_model_id"),
      }),
    );

    const expense = model.objects.Expense?.[0] as Record<string, string>;
    const expenseGrowth = patchPersonalObject(
      model,
      "Expense",
      expense.expense_id!,
      {
        growth_model_id: "22222222-2222-4222-8222-222222222222",
      },
    );
    expect(runPersonalForecast(expenseGrowth, request())).toEqual(
      expect.objectContaining({
        status: "unavailable",
        message: expect.stringContaining("growth_model_id"),
      }),
    );
    const eventBoundExpense = patchPersonalObject(
      model,
      "Expense",
      expense.expense_id!,
      {
        event_trigger_id: "33333333-3333-4333-8333-333333333333",
      },
    );
    expect(runPersonalForecast(eventBoundExpense, request())).toEqual(
      expect.objectContaining({
        status: "unavailable",
        message: expect.stringContaining("event_trigger_id"),
      }),
    );
    expect(
      comparePersonalCashFlowPlans(incomeGrowth, request(), "0.03", income.income_id!),
    ).toEqual(
      expect.objectContaining({
        status: "unavailable",
        message: expect.stringContaining("growth_model_id"),
      }),
    );
  });

  it("builds guided setup from user input without loading the synthetic example", () => {
    const setup = createGuidedSetupDraft({
      modelId: "10000000-0000-4000-8000-000000000001",
      householdId: "10000000-0000-4000-8000-000000000002",
      personId: "10000000-0000-4000-8000-000000000003",
      accountId: "10000000-0000-4000-8000-000000000004",
      incomeId: "10000000-0000-4000-8000-000000000005",
      assetId: "10000000-0000-4000-8000-000000000006",
      liabilityId: "10000000-0000-4000-8000-000000000007",
      expenseId: "10000000-0000-4000-8000-000000000008",
      householdName: "My household",
      monthlyIncome: "1000.00",
      openingCash: "200.00",
      assetValue: "300.00",
      debt: "400.00",
      monthlySpending: "500.00",
      startDate: "2028-02-01",
    });
    expect(setup.objects.Investment).toEqual([]);
    expect(setup.objects.Assumption).toEqual([]);
    expect(setup.objects.Scenario).toEqual([]);
    expect(setup.objects.Household?.[0]).toEqual(
      expect.objectContaining({ name: "My household" }),
    );
    expect(setup.objects.Liability?.[0]).toEqual(
      expect.objectContaining({
        liability_type: "other",
        principal: "400.00",
        current_balance: "400.00",
        interest_rate: "0.0",
      }),
    );
    expect(setup.objects.Liability?.[0]).not.toHaveProperty("maturity_date");
    expect(setup.objects.Liability?.[0]).not.toHaveProperty("collateral_id");
    expect(createSyntheticPersonalDraft().objects.Assumption).toHaveLength(1);
  });

  it("resolves session-only settings into a shared exact calendar-month horizon", () => {
    const settings = sessionSettingsFromHorizon("2028-02-01", 24);
    const forecast = resolvePersonalSessionSettings(settings, "cash_flow");
    const comparison = resolvePersonalSessionSettings(settings, "cash_flow");
    expect(forecast.request).toEqual(
      expect.objectContaining({ simulationEnd: "2030-02-01", months: 24 }),
    );
    expect(comparison.request).toEqual(forecast.request);
    expect(
      comparePersonalCashFlowPlans(
        createSyntheticPersonalDraft(),
        comparison.request!,
        "0.03",
        "90000000-0000-4000-8000-000000000005",
      ).points,
    ).toHaveLength(24);
    expect(
      resolvePersonalSessionSettings(
        { ...settings, asOf: "2028-03-01", dataCutoff: "2028-04-01" },
        "cash_flow",
      ).error,
    ).toContain("Data cutoff");
    expect(
      resolvePersonalSessionSettings(
        { ...settings, simulationEnd: "2028-02-01" },
        "cash_flow",
      ).error,
    ).toContain("Simulation start");
  });

  it("rejects non-month-boundary guided setup dates before session construction", () => {
    expect(isForecastStartDate("2026-01-15")).toBe(false);
    expect(isForecastStartDate("2026-02-30")).toBe(false);
    expect(isForecastStartDate("2026-02-01")).toBe(true);
  });

  it("keeps comparison target ambiguity typed", () => {
    const model = createSyntheticPersonalDraft();
    const income = model.objects.Income?.[0] as Record<string, string>;
    const { income_id: _incomeId, ...secondIncome } = income;
    const ambiguous = addPersonalObject(model, "Income", "10000000-0000-4000-8000-000000000099", {
      ...secondIncome,
      source: "Second income",
      growth_model_id: null,
    });
    const result = comparePersonalCashFlowPlans(ambiguous, request(), "0.05");
    expect(result.status).toBe("unavailable");
    expect(result.diagnostics[0]).toEqual(expect.objectContaining({ code: "SCENARIO_TARGET_MISSING", capability: "cash_flow_comparison" }));
  });

  it("preserves run boundaries, exact results, shortfalls, and real trace references", () => {
    const model = createSyntheticPersonalDraft();
    const result = runPersonalForecast(model, request());
    expect(result).toEqual(
      expect.objectContaining({
        status: "completed",
        asOf: "2026-01-01T00:00:00.000Z",
        dataCutoff: "2026-01-01T00:00:00.000Z",
        actualHistoryAvailable: false,
      }),
    );
    if (result.scope !== "cash_flow" || result.status === "unavailable") throw new Error("expected cash-flow forecast");
    expect(result.points).toHaveLength(3);
    expect(result.points[0]).toEqual(
      expect.objectContaining({
        income: expect.objectContaining({ exact: "6000" }),
        spending: expect.objectContaining({ exact: "4200" }),
        netCashFlow: expect.objectContaining({ exact: "1800" }),
      }),
    );
    expect(result.points[0]!.traceIds.length).toBeGreaterThan(0);

    const expense = model.objects.Expense?.[0] as Record<string, string>;
    const stressed = patchPersonalObject(
      model,
      "Expense",
      expense.expense_id!,
      { amount: "20000.00" },
    );
    const stressResult = runPersonalForecast(stressed, request());
    expect(stressResult.status).toBe("completed");
    if (stressResult.scope !== "cash_flow" || stressResult.status === "unavailable") throw new Error("expected cash-flow forecast");
    expect(stressResult.shortfalls.length).toBeGreaterThan(0);
    expect(stressResult.shortfalls[0]!.unfunded.exact).not.toBe("0");
  });

  it("matches the deterministic scenario engine with explicit configuration deltas", () => {
    const result = comparePersonalCashFlowPlans(
      createSyntheticPersonalDraft(),
      request(),
      "0.06",
      "90000000-0000-4000-8000-000000000005",
    );
    expect(result.status).toBe("completed");
    expect(result.scope).toBe("cash_flow");
    expect(result.configurationDifferences).toContainEqual(
      expect.objectContaining({
        kind: "income_growth",
        assumptionIds: [expect.stringMatching(/^[0-9a-f-]{36}$/)],
      }),
    );
    expect(result.points).toHaveLength(3);
    expect(result.points[0]!.delta.exact).toBe("0");
    expect(result.points[1]!.alternative.exact).not.toBe(
      result.points[1]!.baseline.exact,
    );
    expect(result.points[1]!.traceIds.length).toBeGreaterThan(0);
    expect(result.points[1]!.traceIds.some((id) => id.startsWith("compiler:canonical:"))).toBe(true);
    expect(result.points[1]!.traceIds.some((id) => id.startsWith("scenario:"))).toBe(true);
  });

  it("uses one retirement binding for the ordinary forecast and comparison baseline", () => {
    const model = createSyntheticPersonalDraft();
    const incomeId = "90000000-0000-4000-8000-000000000005";
    const terminationEventId = "96000000-0000-4000-8000-000000000001";
    const boundRequest = { ...request(), retirementBindings: [{ incomeId, terminationEventId, baselineDate: "2026-03-01" }] };
    const forecast = runPersonalForecast(model, boundRequest);
    const comparison = comparePersonalScenarios(model, boundRequest, { scope: "cash_flow", alternatives: [{ scenarioId: "96000000-0000-4000-8000-000000000002", name: "Earlier", changes: [{ kind: "retirement_date", incomeId, targetEventId: terminationEventId, baselineDate: "2026-03-01", newDate: "2026-02-01" }] }] });
    expect(forecast, JSON.stringify(forecast)).toMatchObject({ status: "completed" });
    expect(comparison, JSON.stringify(comparison)).toMatchObject({ status: "completed" });
    if (forecast.scope !== "cash_flow" || forecast.status === "unavailable") throw new Error("expected cash-flow forecast");
    expect(comparison.points.map((point) => point.baseline.exact)).toEqual(forecast.points.map((point) => point.endingCash.exact));
  });

  it("compares multiple explicit alternatives deterministically without flattening scope metrics", () => {
    const model = createSyntheticPersonalDraft();
    const incomeId = String((model.objects.Income?.[0] as Record<string, unknown>).income_id);
    const comparison = { scope: "cash_flow" as const, baselineScenarioId: "90000000-0000-4000-8000-000000000011", alternatives: [
      { scenarioId: "aa000000-0000-4000-8000-000000000001", baseScenarioId: "90000000-0000-4000-8000-000000000011", name: "Higher", changes: [{ kind: "income_growth" as const, incomeId, annualRate: "0.06" }] },
      { scenarioId: "aa000000-0000-4000-8000-000000000002", baseScenarioId: "90000000-0000-4000-8000-000000000011", name: "Lower", changes: [{ kind: "income_growth" as const, incomeId, annualRate: "0.01" }] },
    ] };
    const first = comparePersonalScenarios(model, request(), comparison);
    const second = comparePersonalScenarios(model, request(), comparison);
    expect(first.status).toBe("completed");
    expect(first.alternatives).toHaveLength(2);
    expect(first.points[0]!.metrics).toHaveProperty("recognizedIncome");
    expect(second).toEqual(first);
  });

  it("normalizes explicit comparison parent UUID casing", () => {
    const model = createSyntheticPersonalDraft();
    const incomeId = String((model.objects.Income?.[0] as Record<string, unknown>).income_id);
    const rootId = "90000000-0000-4000-8000-000000000011";
    const result = comparePersonalScenarios(model, request(), { scope: "cash_flow", baselineScenarioId: rootId, alternatives: [{ scenarioId: "aa000000-0000-4000-8000-000000000003", baseScenarioId: rootId.toUpperCase(), name: "Equivalent parent", changes: [{ kind: "income_growth", incomeId, annualRate: "0.06" }] }] });
    expect(result, JSON.stringify(result)).toMatchObject({ status: "completed" });
  });

  it("retains liability compiler capability diagnostics in comparisons", () => {
    const model = structuredClone(createSyntheticPersonalDraft());
    const unsupportedId = "97000000-0000-4000-8000-000000000001";
    (model.objects.Liability as unknown as Record<string, unknown>[]).push({ ...(model.objects.Liability![0] as Record<string, unknown>), liability_id: unsupportedId, liability_type: "credit_card" });
    const liabilityRequest = { ...request("liabilities"), executionOwnerId: "90000000-0000-4000-8000-000000000003", liabilityExecutionProfiles: [{ liabilityId: "90000000-0000-4000-8000-000000000008", kind: "vs4_fixed_monthly_fully_amortizing" as const, paymentAnchor: "2026-01-15", totalPayments: 360, fundingAccountId: "90000000-0000-4000-8000-000000000004", settlementPriority: 1, openingContractStatus: "current" as const }] };
    const result = comparePersonalScenarios(model, liabilityRequest, { scope: "liabilities", alternatives: [{ scenarioId: "97000000-0000-4000-8000-000000000002", name: "Funding", changes: [{ kind: "loan_funding_policy", liabilityId: "90000000-0000-4000-8000-000000000008", policy: { id: "ordered", orderedAccountIds: ["90000000-0000-4000-8000-000000000004"], allowPartial: false, insufficientFundsBehavior: "unfunded" } }] }] });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "LIABILITY_TYPE_UNSUPPORTED", entityId: unsupportedId }));
  });
});
