import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { newPlanning } from "../src/application/scenarioPlanning.js";
import { scenarioStarters } from "../src/application/forecastSetup.js";
import { ENTITY_FIELD_INVENTORY, U1_INVENTORY } from "../ui/authoring/fieldContract.js";
import { WORKFLOW_FIELD_OWNERS, entityFieldOwner } from "../ui/authoring/fieldOwnership.js";
import { createFlagshipHouseholdDraft } from "../src/application/personalMvp.js";
import { goals, requestQuestions, requestFamily, type Goal } from "../src/application/planningRequests.js";

const read = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const inventory = JSON.parse(read("docs/specs/verification/u1-planning-audit.json")) as {
  families: Record<string, { default: string; alternatives: string; classification: string; questions: number[];
    visibility: string; oracle: string; journey: string; questionsByKey?: string[] }>;
  workflow: Record<string, string>; context: Record<string, string>; fieldContract: string[];
  entityFields: Record<string, string[]>; controls: Record<string, [string,string,string][]>;
};
const registry = JSON.parse(read("docs/specs/verification/u1-fact-ownership.json")) as { records: { id: string; owner_surface: string }[] };

describe("Planning assumption and question coverage", () => {
  it("requires a classification, alternatives and evidence paths for every controlled owner", () => {
    expect(Object.keys(inventory.families).sort()).toEqual(registry.records.map(r => r.id).sort());
    for (const [id, row] of Object.entries(inventory.families)) {
      expect(registry.records.filter(r => r.id === id)).toHaveLength(1);
      for (const field of [row.default, row.alternatives, row.classification, row.visibility]) expect(field, id).toBeTruthy();
      expect(row.questions).toHaveLength(2);
      expect(read("test/" + row.oracle)).toContain("expect");
      expect(read("e2e/" + row.journey)).toContain("expect");
    }
    for (const goal of Object.keys(goals)) expect(inventory.families[requestFamily(goal as Goal)]?.questionsByKey?.length).toBeGreaterThan(0);
    expect(inventory.workflow).toEqual(WORKFLOW_FIELD_OWNERS);
    for (const binding of Object.values(WORKFLOW_FIELD_OWNERS)) expect(inventory.families[binding],binding).toBeDefined();
    for (const [context,fields] of Object.entries(ENTITY_FIELD_INVENTORY)) for (const field of fields) {
      for (const variant of ["checking","roth_401k","salary_growth","expense_growth","market_return","other"]) {
        const owner = entityFieldOwner(context, field, variant, variant);
        expect(owner && inventory.families[owner], context + "." + field).toBeTruthy();
      }
    }
    expect(inventory.entityFields).toEqual(ENTITY_FIELD_INVENTORY);
    expect(inventory.fieldContract).toEqual(U1_INVENTORY.fields);
  });
  it("audits conditional questions for every request type, including payment and no-election branches", () => {
    const draft = createFlagshipHouseholdDraft();
    const model = { ...draft, objects: { ...draft.objects,
      Account: [{ account_id:"plan", account_type:"457b", currency:"USD", owner_id:"person" }],
      Household: [{ household_id:"home", members:["person","other"] }],
      Person: [{ person_id:"person", household_id:"home" },{person_id:"other", household_id:"home"}],
      Liability: [{ liability_id:"loan", owner_id:"person", liability_type:"auto", rate_type:"fixed", payment_frequency:"monthly" }],
      Investment: [{ investment_id:"ee", investment_type:"bond", instrument_subtype:"series_ee" }] } };
    for (const goal of Object.keys(goals) as Goal[]) {
      const keys = new Set<string>();
      const kinds = ["","spousal","basis","conversion","contribution","qualified","roth","redemption","extra","enrolled","claim","elect","none"];
      for (const kind of kinds) for (const route of ["bank","payroll"]) {
        const answers = { account:"plan", person:"person", loan:"loan", holding:"ee", kind, route, payer:"employee",
          amount:"10", repeat:"monthly", form:"joint" };
        for (const field of requestQuestions(model, goal, answers)) keys.add(field.key);
      }
      expect([...keys].sort(),goal).toEqual(inventory.families[requestFamily(goal)]!.questionsByKey!.slice().sort());
    }
  });
  it("fails on a new, removed or rebound input site, including conditional JSX", () => {
    const sites: Record<string, string[][]> = {};
    for (const file of readdirSync(new URL("../ui/", import.meta.url), { recursive: true, encoding: "utf8" }).map(String)) {
      if (!file.endsWith(".tsx")) continue;
      const path = "ui/" + file;
      for (const [, tag, attributes] of read(path).matchAll(/<(input|select|textarea|FinancialInput|PercentageInput)\b([^>]*?)(?=\s+on\w+=|>|\/>)/g)) {
        const token = /(?:aria-label|label|fieldKey|name|value|checked|defaultValue)=("[^"]*"|\{[^}]*\})/.exec(attributes!)?.[1] ?? "file";
        (sites[path] ??= []).push([tag!, token.trim().replace(/\s+/g, " ")]);
      }
    }
    expect(Object.keys(sites).sort()).toEqual(Object.keys(inventory.controls).sort());
    for (const [path, controls] of Object.entries(inventory.controls)) {
      expect(sites[path], path).toEqual(controls.map(([tag, token]) => [tag, token]));
      for (const [, token, family] of controls) expect(inventory.families[family] ?? inventory.context[family], path + " " + token).toBeTruthy();
    }
  });
  it("admits only approved scenario defaults, with no monetary election or evidence", () => {
    expect(newPlanning()).toEqual({ adapter: "scenario-planning/v1", projectedLaw: true, defaultPay: "base", starterIds: [], plans: [], overrides: [] });
    expect(scenarioStarters).toEqual({ wages: "0.03", inflation: "0.025", portfolio: "0.05", reserveMonths: "6" });
    for (const id of ["tax.roth_magi","tax.deduction_magi","health.coverage","employer.plan_terms","investment.past_usage","bank.cash_account","tax.withholding"])
      expect(inventory.families[id]?.default).toBe("unknown");
    for (const id of ["investment.payroll","investment.purchase","life.death_event","plan.draw_schedule","plan.pension_request"])
      expect(inventory.families[id]?.default).toBe("none");
  });
});
