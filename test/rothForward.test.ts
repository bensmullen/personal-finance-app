import { describe, expect, it, vi } from "vitest";
import { authorPayrollContributionPlan, createFlagshipHouseholdDraft, exportPersonalModelJson,
  importPersonalModelJson, patchPersonalObject, type PersonalDraft } from "../src/application/personalMvp.js";
import { createGoldenExampleConfiguration, GOLDEN_HOUSEHOLD_IDS as ids } from "../src/application/goldenHousehold.js";
import { contributionCapacityReadModel } from "../src/application/compiler/contributionReadModel.js";
import { objects } from "../src/application/compiler/shared.js";
import { planningReview } from "../src/application/planningReview.js";
import { recordAnnualFinancialFact, resolveAnnualFinancialFact } from "../src/application/financialFacts.js";
import { editWorkplace, newPlanning, planning, savePlanning, workplaceChoice } from "../src/application/scenarioPlanning.js";
import { createHouseholdForecastRequest, restoreHouseholdForecastEvidence } from "../src/application/householdProjection.js";
import { calculationFingerprint } from "../src/application/interactiveForecast.js";
import { executeForecastWorkerRequest } from "../ui/forecast/execute.js";
import { householdEvidenceProof } from "../src/application/mortgageChartData.js";
import { integratedId } from "./fixtures/d1IntegratedHousehold.js";
import { taxBalanceIds } from "../src/state/index.js";
import { money } from "../src/values/index.js";

const group = { personId: ids.person, sponsorId: "Example sponsor", salaryIds: [ids.income] };
const scope = { personId: ids.person, householdId: ids.household, sponsorId: group.sponsorId, taxYear: 2026 };
const key = () => integratedId(501);
const elect = (model: PersonalDraft, rate = "0.05") => authorPayrollContributionPlan(model, {
  primitiveId: integratedId(502), investmentId: ids.retirementInvestment, incomeId: ids.income,
  priority: 10, character: "roth_401k", calculation: { kind: "percent", rate }, planKey: group.sponsorId,
  facts: { taxYear: 2026 }, vestedFraction: "1", excessPolicy: "reject",
});
const run = (draft: PersonalDraft, simulationEnd = "2027-01-01") => {
  const request = createHouseholdForecastRequest({ ...createGoldenExampleConfiguration(), simulationEnd, investmentPurchaseInstructions: [] }, ids.model);
  const response = executeForecastWorkerRequest({ operation: "baseline_forecast", requestId: 1, request,
    model: importPersonalModelJson(exportPersonalModelJson(draft)), fingerprint: calculationFingerprint("baseline_forecast", draft, request),
    performanceContext: { runId: request.runIdentity, dataClassification: "synthetic",
      modelCounts: {}, executionLocation: "browser_worker", cacheState: "miss" } }, { now: () => performance.now() });
  if (response.outcome !== "result" || !("points" in response.result)) throw new Error(JSON.stringify(response).slice(0,1500));
  return response.result;
};

describe("501 · scenario-scoped workplace choices", () => {
  it("leaves a saved plan unchanged and resolves two sparse edits through retirement", () => {
    const draft = elect(createFlagshipHouseholdDraft());
    const original = exportPersonalModelJson(draft);
    const before = planningReview(draft);
    expect(planning(draft)).toBeUndefined();
    for (let year = 2026; year <= 2054; year++) {
      expect(before.roth(group, year)).toMatchObject({ status: "modeled", value: true });
      expect(before.eligible(group, year)?.policy).toBe("base");
      for (const field of ["planHasRoth","eligiblePlanCompensation","priorYearSponsorWages"] as const)
        expect(resolveAnnualFinancialFact(draft,field,{...scope,taxYear:year}).status).toBe("missing");
    }
    expect(before.roth(group,2055)).toBeUndefined();
    expect(before.roth(group,2081)).toBeUndefined();
    const disabled = editWorkplace(newPlanning(),group,2028,{ single:false, roth:"no", pay:{policy:"verified",componentIds:[]} });
    const enabled = editWorkplace(disabled,group,2030,{single:false,roth:"yes",pay:{policy:"base",componentIds:[]}});
    const saved = importPersonalModelJson(exportPersonalModelJson(savePlanning(draft,enabled,key)));
    const after = planningReview(saved);
    expect(after.config?.changes).toHaveLength(2);
    expect(objects(saved,"PrimitiveInstance")).toHaveLength(objects(draft,"PrimitiveInstance").length + 1);
    for (const year of [2026,2027,2028,2029,2030,2050,2054]) {
      const available = year < 2028 || year >= 2030;
      expect(after.roth(group,year)?.value).toBe(available);
      expect(after.eligible(group,year)?.policy).toEqual(available ? "base" : undefined);
    }
    const reverted = editWorkplace(enabled,group,2030);
    expect(reverted).toEqual(disabled);
    expect(workplaceChoice(reverted,group,2050).roth).toBe("no");
    expect(workplaceChoice(reverted,{...group,sponsorId:"Next employer"},2050).roth).toBe("yes");
    expect(workplaceChoice(reverted,{...group,personId:integratedId(505)},2050).policy).toBe("base");
    expect(before.roth(group,2050)?.value).toBe(true);
    expect(exportPersonalModelJson(draft)).toBe(original);
    expect(saved.objects.Transaction).toEqual(draft.objects.Transaction);
    expect(() => savePlanning(draft,{...disabled,changes:[...disabled.changes!,...disabled.changes!]},key)).toThrow();
  });

  it("keeps the duration of the other choice when editing the same starting year", () => {
    const pay = { policy: "verified" as const, componentIds: [] };
    const no = editWorkplace(newPlanning(),group,2028,{ single:false, roth:"no" });
    const oneYearPay = editWorkplace(no,group,2028,{ single:true, pay });
    expect(oneYearPay.changes).toHaveLength(1);
    expect(workplaceChoice(oneYearPay,group,2028)).toMatchObject({policy:"verified",roth:"no"});
    expect(workplaceChoice(oneYearPay,group,2050)).toMatchObject({policy:"base",roth:"no"});
    const exception = editWorkplace(newPlanning(),group,2028,{single:true,roth:"no"});
    const forwardPay = editWorkplace(exception,group,2028,{single:false,pay});
    expect(workplaceChoice(forwardPay,group,2028)).toMatchObject({policy:"verified",roth:"no"});
    expect(workplaceChoice(forwardPay,group,2029)).toMatchObject({policy:"verified",roth:"yes"});
    const both = editWorkplace(no,group,2028,{single:false, pay});
    const oneYearRoth = editWorkplace(both,group,2028,{ single:true, roth:"verified" });
    expect(workplaceChoice(oneYearRoth,group,2028)).toMatchObject({policy:"verified",roth:"verified"});
    expect(workplaceChoice(oneYearRoth,group,2050)).toMatchObject({policy:"verified",roth:"yes"});
  });

  it("rejects invalid wage identity, unsupported cadence, net pay and ambiguous links", () => {
    const draft = elect(createFlagshipHouseholdDraft());
    const source = objects(draft,"Income")[0]!;
    for (const Income of [[],[source,source],[{...source,gross_or_net:"net"}],[{...source,frequency:"weekly"}],
      [{...source,owner_id:integratedId(506)}],[{...source,income_type:"bonus"}]]) {
      const review = planningReview({...draft, objects:{...draft.objects, Income}});
      expect(review.eligible(group,2026)).toBeUndefined();
      expect(review.roth(group,2026)).toBeUndefined();
    }
    expect(planningReview(draft).roth({...group,sponsorId:"Unrelated"},2026)).toBeUndefined();
    const verified = editWorkplace(newPlanning(), group,2026,{single:false,roth:"verified"});
    const assumed = recordAnnualFinancialFact(savePlanning(draft,verified,key), { id: integratedId(507), field:"planHasRoth",
      value:true, scope, provenance:"assumption", reconciledSources:[] });
    expect(planningReview(assumed).roth(group,2026)).toBeUndefined();
    expect(planningReview(assumed).eligible(group,2026)?.amount).toBe("54334.04");
  });

  it("requires prior wages in both preview and execution for a traditional deferral at age 50", () => {
    const draft = createFlagshipHouseholdDraft();
    const account = { ...draft, objects: { ...draft.objects,
      Person: objects(draft,"Person").map(p=>p.person_id === ids.person ? {...p,date_of_birth:"1976-01-01"} : p),
      Account: objects(draft,"Account").map(a=>a.account_id === ids.retirementAccount ?
        {...a,account_type:"traditional_401k",tax_treatment:"tax_deferred"} : a),
      Investment: objects(draft,"Investment").map(i=>i.investment_id === ids.retirementInvestment ?
        {...i,tax_treatment:"tax_deferred"} : i),
    } };
    const election = (planHasRoth?: boolean) => authorPayrollContributionPlan(account, {
      primitiveId: integratedId(512), investmentId: ids.retirementInvestment, incomeId: ids.income,
      priority: 10, character: "traditional_401k", calculation: { kind: "percent", rate: "0.05" },
      planKey: group.sponsorId, facts: { taxYear: 2026, ...(planHasRoth === undefined ? {} : { planHasRoth }) },
      vestedFraction: "1", excessPolicy: "reject",
    });
    const assumedNo = recordAnnualFinancialFact(election(),{id:integratedId(513),field:"planHasRoth",scope,
      value:false,provenance:"assumption",reconciledSources:[]});
    const verified = editWorkplace(newPlanning(),group,2026,{single:false,roth:"verified"});
    for (const traditional of [election(true), savePlanning(assumedNo,verified,key)]) {
      const row = contributionCapacityReadModel(traditional).find(r=>r.bucketIdentity.includes("401k_elective"));
      expect(row?.annualLimit).toBeUndefined();
      expect(row?.diagnostics).toContain("ROTH_CATCHUP_PLAN_AND_PRIOR_WAGES_REQUIRED");
      expect(JSON.stringify(run(traditional).diagnostics)).toContain("ROTH_CATCHUP_PLAN_AND_PRIOR_WAGES_REQUIRED");
    }
  },30000);

  it("keeps no election and zero election cash identical, including tax", () => {
    const original = createFlagshipHouseholdDraft();
    const baseline = run(original), zero = run(elect(original, "0"));
    expect(zero.points.map(p=>[p.cash,p.netWorth])).toEqual(baseline.points.map(p=>[p.cash,p.netWorth]));
    expect(zero.contributionCapacities.map(r=>r.forecastUsage)).toEqual(["0","0"]);
    expect(baseline.contributionCapacities.every(r=>r.bucketIdentity === "unconfigured")).toBe(true);
  },30000);

  it("suppresses the affected worker years, then recovers from a later change without changing 2026–27", () => {
    const base = elect(patchPersonalObject(createFlagshipHouseholdDraft(),"Assumption",ids.salaryGrowthAssumption,{value:"0"}));
    const no = editWorkplace(newPlanning(),group,2028,{single:false,roth:"no"});
    const restore = editWorkplace(no,group,2030,{single:false,roth:"yes"});
    const result = run(savePlanning(base,restore,key),"2031-01-01");
    expect(result.points).toHaveLength(60);
    expect(result.contributionCapacities.filter(r=>r.bucketIdentity.includes("401k_elective")).map(r=>[r.year,r.forecastUsage]))
      .toEqual([[2026,"2700"],[2027,"5400"],[2030,"5400"]]);
    expect(JSON.stringify(result.diagnostics)).toContain("ROTH_FEATURE_UNAVAILABLE");
    expect(result.actualHistoryAvailable).toBe(false);
  },60000);

  it("honors recorded No even before age 50 and invalidates replay on correction or withdrawal", () => {
    const model = elect(createFlagshipHouseholdDraft());
    const no = recordAnnualFinancialFact(model,{id:integratedId(503),field:"planHasRoth",scope,value:false,reconciledSources:[]});
    expect(()=>recordAnnualFinancialFact(no,{id:integratedId(504),field:"planHasRoth",scope,value:true,
      provenance:"assumption",reconciledSources:[integratedId(503)]})).toThrow(/SOURCE_CORRECTION/);
    const yes = recordAnnualFinancialFact(no,{id:integratedId(504),field:"planHasRoth",scope,value:true,reconciledSources:[integratedId(503)]});
    expect(planningReview(no).roth(group,2026)).toMatchObject({status:"known",value:false});
    expect(planningReview(no).roth(group,2027)).toMatchObject({status:"modeled",value:true});
    const denied = run(no);
    expect(JSON.stringify(denied.diagnostics)).toContain("ROTH_FEATURE_UNAVAILABLE");
    expect(denied.contributionCapacities.every(r => !r.forecastUsage || r.forecastUsage === "0")).toBe(true);
    const allowed = run(yes);
    expect(allowed.contributionCapacities.find(r=>r.bucketIdentity.includes("401k_elective"))).toMatchObject({forecastUsage:"2716.71"});
    const proof = householdEvidenceProof(allowed.points);
    for (const changed of [no,model]) expect(()=>restoreHouseholdForecastEvidence(structuredClone(proof),changed)).toThrow();
  },30000);

  it("replays the actual worker's July journal and checks Roth cash, tax and capacity against independent amounts", async () => {
    const baseline = createFlagshipHouseholdDraft();
    const base = run(baseline);
    const draft = elect(baseline);
    expect(importPersonalModelJson(exportPersonalModelJson(draft))).toEqual(draft);
    const forecast = run(draft);
    expect(forecast.status).toBe("completed");
    expect(forecast.contributionCapacities.find(r=>r.bucketIdentity.includes("401k_elective")))
      .toMatchObject({modeledRoth:true,annualLimit:"24500",forecastUsage:"2716.71",remaining:"21783.29"});
    expect(forecast.contributionCapacities.find(r=>r.bucketIdentity.includes("401k_additions")))
      .toMatchObject({modeledCompensation:true,annualLimit:"54334.04",forecastUsage:"2716.71",remaining:"51617.33"});
    expect(money(base.points[6]!.cash.amount).minus(money(forecast.points[6]!.cash.amount))).toEqual(money("450"));
    expect(money(base.points[11]!.cash.amount).minus(money(forecast.points[11]!.cash.amount))).toEqual(money("2716.71"));
    expect(forecast.points.map(p=>[p.statementIncome,p.statementExpenses])).toEqual(base.points.map(p=>[p.statementIncome,p.statementExpenses]));
    const artifact = JSON.parse(JSON.stringify(householdEvidenceProof(forecast.points)));
    vi.resetModules();
    const fresh = await import("../src/application/householdProjection.js");
    const restored = fresh.restoreHouseholdForecastEvidence(artifact,structuredClone(draft));
    const { replayHouseholdForecastWindow } = await import("../src/simulation/householdExecution.js");
    const { runCompiledHouseholdProjection } = await import("../src/simulation/r3/referenceHouseholdExecution.js");
    const { canonicalSerialize } = await import("../src/simulation/run.js");
    const { kernel,runContext } = restored.replay;
    const actual = replayHouseholdForecastWindow(restored,{ start:runContext.simulationStart,end:runContext.simulationEnd });
    const reference = runCompiledHouseholdProjection({compiled:kernel.executable,runContext});
    expect(canonicalSerialize(actual.state)).toBe(canonicalSerialize(reference.state));
    expect(canonicalSerialize(actual.periods.map(p=>p.transactions))).toBe(canonicalSerialize(reference.periods.map(p=>p.transactions)));
    const july = actual.periods[6]!.transactions.find(tx=>tx.type === "payroll_income")!;
    expect(july.legs.find(l=>l.type === "asset" && l.entityId === ids.retirementInvestment)?.amount.amount.toString()).toBe("450");
    // 9,000 gross less 2,520 federal, 276.30 PA, 336.15 local and 450 Roth.
    for (const [authority,withheld] of [["US:FEDERAL","2520"],["US:PA","276.3"],["US:PA:PHILADELPHIA:WAGE","336.15"]] as const) {
      const id = taxBalanceIds(authority, "2026").creditPositionId;
      expect(july.legs.find(l=>l.type === "asset" && l.entityId === id)?.amount.amount.toString()).toBe(withheld);
    }
    expect(july.legs.find(l=>l.type === "cash" && l.accountId === ids.checking)?.amount.amount.toString()).toBe("5417.55");
    expect(july.legs.find(l=>l.type === "income")?.amount.amount.toString()).toBe("9000");
    const entries = Object.values(actual.state.contributions ?? {});
    expect(entries).toHaveLength(6);
    expect(entries.every(e=>e.character === "roth_401k" && e.incomeId === ids.income && !e.eligibleDeduction)).toBe(true);
    expect(entries[0]!.buckets.find(b=>b.identity.includes("401k_elective"))?.facts?.rothBasis).toBe("modeled-roth/v1:2026");
  },60000);
});
