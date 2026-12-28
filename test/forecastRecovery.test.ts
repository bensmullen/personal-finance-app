import { GOLDEN_HOUSEHOLD_IDS } from "../src/application/goldenHousehold.js";
import { expect, test } from "vitest";
import { createGoldenHouseholdDraft, createFlagshipHouseholdDraft, patchPersonalObject, validatePersonalDraft, sessionSettingsFromHorizon } from "../src/application/personalMvp.js";
import { explain, forecastRecovery, type RecoveryInput } from "../ui/authoring/forecastRecovery.js";
import { scalarUndo, sessionUndo } from "../ui/authoring/localEdit.js";
import { normalizePersonalInput } from "../src/application/forecastSetup.js";

const draft = createFlagshipHouseholdDraft();
const income = GOLDEN_HOUSEHOLD_IDS.income;
const settings = sessionSettingsFromHorizon("2026-01-01", 12);
const base: RecoveryInput = { draft, settings, settingsProblem: undefined, missing: [], issues: [],
  available: true, pending: false, lifecycle: "incomplete", diagnostics: [], shortfalls: 0, stopped: false };
const source = { code: "HOUSEHOLD_SOURCE_PUBLISHER_UNAVAILABLE", message: "PRIVATE_ACCOUNT_" + income };
const payroll = { code: "PFA-TAX-009", category: "payroll_source_unsupported", entityType: "tax_capability", entityId: income };

test("current evidence prioritizes exact repairs, keeps years separate and isolates external authority", () => {
  const rows = forecastRecovery({ ...base, diagnostics: [
    { ...payroll, category: "contribution_annual_facts", taxYear: "2028" },
    source, source, payroll, payroll,
    { ...payroll, category: "contribution_annual_facts", taxYear: "2029" },
    { code: "RETIREMENT_FUNDED_RMD_ROUTE_UNSUPPORTED" },
  ] });
  expect(rows.map(row => row.action?.kind)).toEqual(["entity", "sources", "sources", "contributions", "contributions"]);
  expect(rows[0]!.action).toMatchObject({ target: { id: income, objectType: "Income" } });
  expect(rows[1]!.problem).not.toContain(income);
  expect(rows[2]!.problem).toMatch(/cannot be funded/);
  expect(rows[4]!.problem).toContain("2029");
});

test("preflight suppresses obsolete diagnostics and targets the exact field even without a record ID", () => {
  const invalid = patchPersonalObject(draft, "Income", income, { amount: "" });
  const rows = forecastRecovery({ ...base, draft: invalid, issues: validatePersonalDraft(invalid), diagnostics: [source],
    settings: { ...settings, simulationStart: "2026-01-15" }, settingsProblem: "Use a month start." });
  expect(rows.map(row => row.action)).toEqual([{ kind: "setup", target: "simulationStart" },
    { kind: "entity", target: expect.objectContaining({ id: income, field: "amount" }) }]);
  expect(forecastRecovery({ ...base, lifecycle: "error", diagnostics: [source] })[0]!.action).toEqual({ kind: "retry" });
  expect(forecastRecovery({ ...base, pending: true, diagnostics: [source] })).toEqual([]);
});

test("one-field inverse preserves earlier changes, does not restore books or compound edits", () => {
  const earlier = patchPersonalObject(draft, "Income", income, { source: "My paycheck" });
  const later = patchPersonalObject(earlier, "Income", income, { amount: "0.01" });
  let restored = later;
  scalarUndo(earlier, later, model => { restored = model; })!.restore();
  expect(restored).toEqual(earlier);
  expect(restored.objects.Event).toBe(later.objects.Event);
  expect(scalarUndo(draft, later, () => {})).toBeUndefined();
  expect(sessionUndo(settings, { ...settings, simulationEnd: "", asOf: "" }, () => {})).toBeUndefined();
  expect(normalizePersonalInput(" $1,200.01 ", "money", "USD")).toMatchObject({ canonical: "1200.01" });
  expect(normalizePersonalInput("1.001", "money", "USD").ok).toBe(false);
  expect(normalizePersonalInput("02/03/2027", "date").ok).toBe(false);
});

test.each([1, 12, 24])("repeated diagnostics over %i periods do not duplicate recovery records or read source books", periods => {
  const evidence = { ...source, get projectedLaw(): never { throw Error("source book accessed"); } };
  const rows = forecastRecovery({ ...base, diagnostics: Array(periods * 1000).fill(evidence) });
  expect(rows).toHaveLength(1);
  expect(rows[0]!.evidence).toBe(evidence);
});

test("managed investment returns route to the existing clear-only control, never a new writer", () => {
  const id = GOLDEN_HOUSEHOLD_IDS.retirementInvestment;
  const model = patchPersonalObject(draft, "Investment", id, { volatility: "0.12" });
  const [issue] = forecastRecovery({ ...base, draft: model, lifecycle: "unsupported",
    diagnostics: [{ code: "INVESTMENT_STOCHASTIC_RETURN_UNSUPPORTED", entityType: "Investment", entityId: id, fieldPath: "volatility" }] });
  expect(issue?.action).toMatchObject({ kind: "entity", target: { id, field: "volatility" } });
  expect(issue?.remedy).toContain("only if");
});

test("contradictory membership precedes unavailable setup choices", () => {
  const conflict = { ...draft, objects: { ...draft.objects, Person: draft.objects.Person!.map(person =>
    ({ ...(person as Record<string, string>), household_id: "90000000-0000-4000-8000-000000000077" })) } };
  const rows = forecastRecovery({ ...base, draft: conflict, missing: [{ target: "cashAccount", message: "Choose an account" }] });
  expect(rows).toHaveLength(1);
  expect(rows[0]?.evidence?.code).toBe("HOUSEHOLD_MEMBERSHIP_CONTRADICTION");
  expect(rows[0]?.action?.kind).not.toBe("setup");
});
test("missing paycheck withholding points to the existing paycheck writer", () => {
  const [issue] = forecastRecovery({ ...base, diagnostics: [{ ...payroll, category: "wage_gross_to_net_withholding", taxYear: "2026" }] });
  expect(issue?.action?.kind).toBe("paycheck");
  expect(issue?.problem).toContain("2026");
});

test("an exact annual repair never substitutes a different person, sponsor or year", () => {
  const d = { code: "RULE_INPUT_INVALID", operation: "payroll contribution", entityType: "contribution",
    requirement: "PLAN_COMPENSATION_REQUIRED", personId: GOLDEN_HOUSEHOLD_IDS.person,
    householdId: GOLDEN_HOUSEHOLD_IDS.household, character: "roth_401k", sponsorId: "North", taxYear: "2026" };
  const rows = forecastRecovery({ ...base, diagnostics: [d, d, { ...d, taxYear: "2027" }, { ...d, sponsorId: "South" }] });
  expect(rows).toHaveLength(3);
  expect(rows.map(row => row.action)).toEqual([["North",2026],["North",2027],["South",2026]].map(([sponsorId,taxYear]) =>
    ({ kind: "annual", field: "eligiblePlanCompensation", scope: { personId: d.personId, householdId: d.householdId, sponsorId, taxYear } })));
  const ambiguous = { ...draft, objects: { ...draft.objects, Person: [...draft.objects.Person!, ...draft.objects.Person!] } };
  for (const model of [ambiguous, { ...draft, objects: { ...draft.objects, Person: [] } }]) {
    expect(explain(d,model,true).action?.kind).toBe("import");
    expect(forecastRecovery({ ...base, draft: model, diagnostics: [d] })[0]?.action?.kind).toBe("import");
  }
});
test("unidentified facts stay unattributed and private worker text is not recovery copy", () => {
  const rows = forecastRecovery({ ...base, diagnostics: [{ code: "RULE_INPUT_INVALID", message: "PRIVATE_ACCOUNT_" + income }] });
  expect(rows[0]?.problem).toContain("did not identify");
  expect(rows[0]?.problem).not.toContain(income);
  expect(rows[0]?.action?.kind).toBe("review");
});

test("rejected IRA purchase targets the holding amount and never substitutes a date edit", () => {
  const model = createGoldenHouseholdDraft();
  const rejection = {code: "CONTRIBUTION_LIMIT_APPLIED", character: "traditional_ira", fieldPath: "purchaseAmount", taxYear: "2026"};
  const investmentId = GOLDEN_HOUSEHOLD_IDS.brokerageInvestment;
  expect(explain({...rejection,positionId:investmentId},model,true).action).toEqual({kind:"allocation",investmentId,field:"purchaseAmount"});
  expect(explain(rejection,model,true).action).toEqual({kind:"import"});
});

test("missing source authority remains distinct within a shared code and cannot route to a personal fact", () => {
  const diagnostics = ["original","bank_signer","law","legal_authority","health_inventory"].map(requirement => ({
    operation:"Published source selection",code:"HOUSEHOLD_SOURCE_SET_INCOMPLETE",requirement,
    householdId: GOLDEN_HOUSEHOLD_IDS.household,message:"PRIVATE_ORIGINAL",
  }));
  const rows = forecastRecovery({...base,diagnostics:[...diagnostics,...diagnostics]});
  expect(new Set(rows.map(row=>row.problem)).size).toBe(5);
  expect(rows.map(row=>row.problem)).toEqual(["original","signer","tax or premium","custodian","health"].map(part=>expect.stringContaining(part)));
  expect(rows.every(row=>row.action.kind==="sources" && !row.problem.includes("PRIVATE"))).toBe(true);
});

test("a malformed saved ID identifies its requirement and record without turning a bad value into a link", () => {
  const records = draft.objects.Income!.map(row => ({...row as object,income_id:"PRIVATE_BAD_ID", owner_id:"PRIVATE_OWNER"}));
  const model = {...draft,objects:{...draft.objects,Income:records}};
  const issues = validatePersonalDraft(model);
  const rows = forecastRecovery({...base,draft:model,issues}).filter(row => row.evidence?.operation==="Saved model validation");
  const ownId = rows.find(row=>row.evidence?.fieldPath==="income_id")!;
  expect(ownId.problem).toMatch(/Income 1 .*Income identifier must be a valid UUID/);
  expect(ownId.evidence).toMatchObject({recordIndex:0,requirement:"income id must be a UUID"});
  expect(ownId.action.kind).toBe("import");
  expect(rows.find(row=>row.evidence?.fieldPath==="owner_id")?.problem).toContain("Owner must be a valid UUID");
  expect(JSON.stringify(rows)).not.toContain("PRIVATE");
});

test("same tax finding stays separate by comparison leg and run", () => {
  const item = {entityType:"tax_capability", category:"rule_selection", taxYear:"2026", jurisdiction:"US:NY", requirement:"RULE_NOT_ACTIVE"};
  const primary = {...item,comparisonLeg:0,comparisonRunId:"first"};
  const alternate = {...primary,comparisonLeg:1};
  const rows = forecastRecovery({...base,diagnostics:[primary,alternate,primary,{...alternate,comparisonRunId:"second"}]});
  expect(rows.map(r=>[r.evidence?.comparisonLeg,r.evidence?.comparisonRunId])).toEqual([[0,"first"],[1,"first"],[1,"second"]]);
});
