import { describe, expect, it } from "vitest";
import { createFlagshipHouseholdDraft, exportPersonalModelJson, importPersonalModelJson, patchPersonalObject, type PersonalDraft } from "../src/application/personalMvp.js";
import { GOLDEN_HOUSEHOLD_IDS as ids } from "../src/application/goldenHousehold.js";
import { objects } from "../src/application/compiler/shared.js";
import { changeOverride, newPlanning, planning, savePlanning } from "../src/application/scenarioPlanning.js";
import { planningReview } from "../src/application/planningReview.js";
import { resolveAnnualFinancialFact, recordAnnualFinancialFact } from "../src/application/financialFacts.js";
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
    expect(planningReview(createFlagshipHouseholdDraft()).eligible(group,2026)).toBeUndefined();
    const draft = model(), bonusId = integratedId(854);
    const withBonus = { ...draft, objects: { ...draft.objects, Income: [...objects(draft,"Income"),
      { ...objects(draft,"Income")[0]!, income_id: bonusId, income_type: "bonus", amount: "250", related_event_id: null, growth_model_id: null }] } };
    expect(planningReview(withBonus).eligible(group,2026)).toMatchObject({ amount: "54000", capacity: "54000", status: "modeled" });
    const policy = { ...group, componentIds: [bonusId], firstYear: 2026, lastYear: 2026, policy: "bonus" as const };
    const extra = savePlanning(withBonus, { ...newPlanning(), plans: [policy] }, key);
    expect(planningReview(extra).eligible(group,2026)?.amount).toBe("55500");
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
