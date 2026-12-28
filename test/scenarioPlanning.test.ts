import { describe, expect, it } from "vitest";
import { createFlagshipHouseholdDraft, exportPersonalModelJson, importPersonalModelJson, patchPersonalObject, type PersonalDraft } from "../src/application/personalMvp.js";
import { GOLDEN_HOUSEHOLD_IDS as ids } from "../src/application/goldenHousehold.js";
import { objects } from "../src/application/compiler/shared.js";
import { changeOverride, editWorkplace, newPlanning, planning, savePlanning } from "../src/application/scenarioPlanning.js";
import { planningReview } from "../src/application/planningReview.js";
import { resolveAnnualFinancialFact, recordAnnualFinancialFact } from "../src/application/financialFacts.js";
import { reserveTarget, initializePlanning } from "../src/application/forecastSetup.js";
import { integratedId } from "./fixtures/d1IntegratedHousehold.js";

const key = () => integratedId(853);
const group = { personId: ids.person, sponsorId: "Plan A", salaryIds: [ids.income] };
const scope = { personId: ids.person, householdId: ids.household, sponsorId: group.sponsorId, taxYear: 2026 };
const model = (rate = "0") => savePlanning(patchPersonalObject(createFlagshipHouseholdDraft(), "Assumption", ids.salaryGrowthAssumption, { value: rate }), newPlanning(), key);
const salary = (draft: PersonalDraft, changes: Record<string, string>): PersonalDraft => ({ ...draft, objects: { ...draft.objects,
  Income: objects(draft,"Income").map(row => ({ ...row, ...changes })) } });

describe("Scenario pay is never annual evidence", () => {
  it("uses posted cents, P08 months, the July hire and the retirement boundary", () => {
    const flat = planningReview(model());
    expect(flat.annual(ids.income, 2026)).toMatchObject({ amount: "54000", count: 6 });
    expect(flat.annual(ids.income, 2027)?.amount).toBe("108000");
    expect(flat.annual(ids.income, 2055)?.amount).toBe("0");
    const cents = salary(model(), { amount: "0.005", end_date: "2026-07-02" });
    expect(planningReview(cents).annual(ids.income, 2026)?.amount).toBe("0.01");
    for (const [rate, expected] of [["0.03","18022.2"], ["-0.19","17843.34"]] as const) {
      const two = salary(model(rate), { end_date: "2026-08-02" });
      expect(planningReview(two).annual(ids.income, 2026)?.amount).toBe(expected);
    }
    expect(planningReview(salary(model(), { gross_or_net: "net" })).annual(ids.income, 2026)).toBeUndefined();
  });
  it("persists only explicit changes, supports zero, restores the calculation and invalidates stale pay", () => {
    const original = model();
    const first = changeOverride(original, ids.income, 2026, { monthly: "0", reason: "Leave" }, key);
    const second = changeOverride(first, ids.income, 2027, { monthly: "10000", reason: "Raise" }, key);
    const loaded = importPersonalModelJson(exportPersonalModelJson(second));
    expect(planningReview(loaded).annual(ids.income, 2026)).toMatchObject({ amount: "0", original: "54000" });
    expect(planningReview(loaded).annual(ids.income, 2027)?.amount).toBe("120000");
    expect(planningReview(salary(loaded, { amount: "8500" })).annual(ids.income, 2027)).toBeUndefined();
    const restored = changeOverride(loaded, ids.income, 2026, undefined, key);
    expect(planningReview(restored).annual(ids.income, 2026)?.amount).toBe("54000");
    expect(planning(restored)?.overrides).toHaveLength(1);
    expect(planning(original)?.overrides).toEqual([]);
    expect(restored.objects.Transaction).toEqual(original.objects.Transaction);
  });
  it("requires a scenario, respects same-year confirmed zero and includes only linked employer components", () => {
    const legacy = createFlagshipHouseholdDraft();
    expect(planningReview(legacy).eligible(group,2026)).toMatchObject({ amount: "54334.04", status: "modeled" });
    expect(planning(legacy)).toBeUndefined();
    const verified = savePlanning(legacy, { ...newPlanning(), defaultPay: "verified" }, key);
    expect(planningReview(verified).eligible(group,2026)).toBeUndefined();
    const draft = model(), bonusId = integratedId(854);
    const withBonus = { ...draft, objects: { ...draft.objects, Income: [...objects(draft,"Income"),
      { ...objects(draft,"Income")[0]!, income_id: bonusId, income_type: "bonus", amount: "250", related_event_id: null, growth_model_id: null }] } };
    expect(planningReview(withBonus).eligible(group,2026)).toMatchObject({ amount: "54000", capacity: "54000", status: "modeled" });
    const addBonus = editWorkplace(newPlanning(),group,2028,{single:false,pay:{policy:"bonus",componentIds:[bonusId]}});
    const custom = editWorkplace(addBonus,group,2030,{single:false,pay:{policy:"custom",componentIds:[bonusId]}});
    const choices = planningReview(savePlanning(withBonus,custom,key));
    expect([2027,2028,2029,2030,2050].map(y=>choices.eligible(group,y)?.amount))
      .toEqual(["108000","111000","111000","3000","3000"]);
    expect(planningReview(savePlanning(withBonus,editWorkplace(custom,group,2030),key)).eligible(group,2050)?.amount).toBe("111000");
    expect(planningReview(savePlanning(draft,custom,key)).eligible(group,2028)).toBeUndefined();
    const policy = { ...group, componentIds: [bonusId], firstYear: 2026, lastYear: 2026, policy: "bonus" as const };
    const extra = savePlanning(withBonus, { ...newPlanning(), plans: [policy] }, key);
    expect(planningReview(extra).eligible(group,2026)?.amount).toBe("55500");
    const subset = savePlanning(extra, { ...newPlanning(), plans: [{ ...policy,policy:"custom" }] }, key);
    expect(planningReview(subset).eligible(group,2026)?.amount).toBe("1500");
    expect(() => savePlanning(extra, { ...newPlanning(), plans: [policy, { ...policy, sponsorId:"Plan B" }] }, key)).toThrow();
    expect(planningReview(extra).eligible(group,2027)).toMatchObject({ amount: "108000", capacity: "72000" });
    expect(planningReview(extra).eligible({ ...group, personId: integratedId(855) },2026)).toBeUndefined();
    expect(resolveAnnualFinancialFact(extra,"eligiblePlanCompensation",scope).status).toBe("missing");
    const actual = recordAnnualFinancialFact(extra, { id: integratedId(856), scope, field: "eligiblePlanCompensation", value: "0", reconciledSources: [] });
    expect(planningReview(actual).eligible(group,2026)).toMatchObject({ status: "known", amount: "0", capacity: "0" });
    expect(planningReview(actual).eligible({ ...group, sponsorId: "Plan B" },2026)?.amount).toBe("54000");
    expect(() => savePlanning(extra, { ...newPlanning(), plans: [policy, { ...policy }] }, key)).toThrow();
    expect(planningReview({ ...extra, objects: { ...extra.objects, Income: draft.objects.Income! } }).eligible(group,2026)).toBeUndefined();
  });
});

import { authorPayrollContributionPlan } from "../src/application/compiler/payrollAuthoring.js";
import { createGoldenExampleConfiguration } from "../src/application/goldenHousehold.js";
import { createHouseholdForecastRequest } from "../src/application/householdProjection.js";
import { calculationFingerprint } from "../src/application/interactiveForecast.js";
import { executeForecastWorkerRequest } from "../ui/forecast/execute.js";

it("rebuilds only forecast additions on a fresh worker at 1, 12 and 24 months without accumulating annual originals", () => {
  const elected = authorPayrollContributionPlan(model(), { primitiveId: integratedId(860), investmentId: ids.retirementInvestment,
    incomeId: ids.income, priority: 10, planKey: group.sponsorId, character: "roth_401k", calculation: { kind: "percent", rate: "0.05" },
    vestedFraction: "1", excessPolicy: "reject", facts: { taxYear: 2026 } });
  const draft = changeOverride(elected, ids.income, 2027, { monthly: "5000", reason: "Reduced hours" }, key);
  const original = exportPersonalModelJson(draft);
  const bytes: number[] = [];
  for (const [months, simulationEnd] of [[1,"2026-02-01"],[12,"2027-01-01"],[24,"2028-01-01"]] as const) {
    const request = createHouseholdForecastRequest({ ...createGoldenExampleConfiguration(), simulationEnd, investmentPurchaseInstructions: [] }, ids.model);
    const fingerprint = calculationFingerprint("baseline_forecast", draft, request);
    const response = executeForecastWorkerRequest({ operation: "baseline_forecast", requestId: months, fingerprint, request,
      model: importPersonalModelJson(original), performanceContext: { runId: request.runIdentity, dataClassification: "synthetic",
        modelCounts: {}, executionLocation: "browser_worker", cacheState: "miss" } }, { now: () => performance.now() });
    if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response.outcome === "error" ? response.error : response.result));
    const result = response.result;
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("completed");
    expect(result.points).toHaveLength(months);
    expect(result.contributionCapacities.find(row => row.year === 2026 && row.bucketIdentity.includes("401k_additions")))
      .toMatchObject({ annualLimit: "54000", forecastUsage: months === 1 ? "0" : "2700", modeledCompensation: true });
    if (months === 24) expect(result.contributionCapacities.find(row => row.year === 2027 && row.bucketIdentity.includes("401k_additions")))
      .toMatchObject({ annualLimit: "60000", forecastUsage: "3000", provenance: "projected_current_law", modeledCompensation: true });
    expect(resolveAnnualFinancialFact(draft,"eligiblePlanCompensation",scope).status).toBe("missing");
    expect(exportPersonalModelJson(draft)).toEqual(original);
    bytes.push(JSON.stringify(result.contributionCapacities).length);
    expect(bytes.at(-1)!).toBeLessThan(result.contributionCapacities.length * 1024);
    expect(result.contributionCapacities.filter(r=>r.modeledRoth)).toHaveLength(months === 24 ? 2 : 1);
  }
  expect(bytes[2]!).toBeLessThan(bytes[1]! * 3);
}, 30000);

it("uses established essentials for a goal and never presumes savings or tax facts", () => {
  const draft = createFlagshipHouseholdDraft();
  const before = exportPersonalModelJson(draft);
  let id = 870;
  const planned = initializePlanning(draft, () => integratedId(id++));
  expect(reserveTarget(planned,"6")).toEqual({ monthly: "3800", goal: "22800" });
  expect(reserveTarget(planned,"0")?.goal).toBe("0");
  expect(reserveTarget({ ...planned, objects: { ...planned.objects, Expense: objects(planned,"Expense")
    .map(e => ({ ...e, essentiality: null })) } }, "6")).toBeUndefined();
  expect(planned.objects.Event).toEqual(draft.objects.Event);
  expect(planned.objects.Transaction).toEqual(draft.objects.Transaction);
  expect(planned.objects.Account).toEqual(draft.objects.Account);
  expect(initializePlanning(planned, key)).toBe(planned);
  expect(exportPersonalModelJson(draft)).toBe(before);
  for (const field of ["priorYearSponsorWages","planHasRoth","taxableCompensation","deductionMagi","rothMagi","hsaCoverage"] as const)
    expect(resolveAnnualFinancialFact(planned,field,scope).status, field).toBe("missing");
});

it("separates workers, concurrent jobs, partial years and a month-end skip", () => {
  const draft = model(), second = integratedId(891), another = integratedId(892), owner = integratedId(893);
  const source = objects(draft,"Income")[0]!;
  const job = { ...source, income_id: second, growth_model_id: null, related_event_id: null, amount: "2500",
    start_date: "2026-10-31", end_date: "2026-12-31" };
  const joined = { ...draft, objects: { ...draft.objects,
    Household: objects(draft,"Household").map(row => ({ ...row, members: [ids.person,owner] })),
    Person: [...objects(draft,"Person"), { ...objects(draft,"Person")[0]!, person_id: owner }],
    Income: [source,job,{ ...job, income_id: another, owner_id: owner, amount:"1000", start_date:"2026-12-31" }] } };
  const view = planningReview(joined);
  expect(view.eligible(group,2026)?.amount).toBe("54000");
  const b = { ...group, sponsorId:"Plan B", salaryIds:[second] };
  expect(view.eligible(b,2026)?.amount).toBe("5000");
  expect(view.eligible(b,2027)?.amount).toBe("0");
  expect(view.eligible({ ...b, personId:owner },2026)).toBeUndefined();
  expect(view.eligible({ ...b, personId:owner, salaryIds:[another] },2026)?.amount).toBe("1000");
  expect(view.eligible({ ...b, salaryIds:[second,second] },2026)).toBeUndefined();
  const scoped = planningReview(savePlanning(joined,editWorkplace(newPlanning(),b,2026,{single:false,roth:"no"}),key));
  expect(scoped.roth(b,2026)?.value).toBe(false);
  expect(scoped.roth(b,2027)).toBeUndefined();
  expect(scoped.roth(group,2026)?.value).toBe(true);
  expect(scoped.roth({...b,personId:owner,salaryIds:[another]},2026)?.value).toBe(true);
  expect(scoped.roth({...b,salaryIds:[ids.income]},2026)).toBeUndefined();
  const verifiedOnly = savePlanning(joined, { ...newPlanning(), plans: [{ ...b, policy:"verified",
    componentIds:[],firstYear:2026,lastYear:2026 }] },key);
  expect(planningReview(verifiedOnly).eligible(b,2026)).toBeUndefined();
  expect(planningReview(verifiedOnly).eligible(group,2026)?.amount).toBe("54000");
});
