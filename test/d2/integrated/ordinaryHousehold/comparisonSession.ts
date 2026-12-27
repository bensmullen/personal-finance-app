import { compileCashFlow, compileExecutableScenario } from "../../../../src/application/compiler/index.js";
import { registerHouseholdSourceSetPublisher } from "../../../../src/application/householdSourceSelection.js";
import { createSyntheticPersonalDraft, type JsonObject, type PersonalDraft } from "../../../../src/application/personalMvp.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { canonicalSerialize, scenarioId } from "../../../../src/simulation/run.js";
import { resolveScenario, type ExecutableScenario } from "../../../../src/simulation/scenario.js";
import { instant } from "../../../../src/time/index.js";
import { ordinaryHouseholdModel, publishOrdinaryWithdrawal } from "../retirementCash/fundedScenario.js";
import { fixture } from "../retirementCash/scenario.js";

export function installComparisonSession() {
  const { model: authored, request: published } = ordinaryHouseholdModel(2);
  const baselineModel: PersonalDraft = authored;
  const expense = createSyntheticPersonalDraft().objects.Expense![0] as Record<string, unknown>;
  const model = { ...baselineModel, objects: { ...baselineModel.objects,
    Scenario: baselineModel.objects.Scenario!.map(plan => ({ ...(plan as JsonObject), start_date: "2026-06-01", end_date: "2026-08-01" })),
    Expense: [{ ...expense, amount: "10.01", start_date: "2026-07-01", end_date: null }] as never } };
  const { retirementCashSource, ...compiler } = published.compiler;
  const baseline = retirementCashSource!;
  const originalSourceSet = { publisherId: "test-comparison-custodian", runId: published.runIdentity };
  const rootId = scenarioId(baseline.scenarioId);
  const alternativeId = scenarioId("a1490000-0000-4000-8000-000000000002");
  const instantHorizon = { start: instant("2026-06-01T00:00:00.000Z"), end: instant("2026-08-01T00:00:00.000Z") };
  const root: ExecutableScenario = { scenarioId: rootId, name: rootId, horizon: instantHorizon, timestep: "monthly",
    enabled: true, stochastic: false, simulationCount: 1, changes: [] };
  const intent = { scenarioId: alternativeId, name: "What-if alternative", changes: [
    { kind: "expense_inflation" as const, expenseId: String(expense.expense_id), annualRate: "0.12" },
  ] };
  const base = compileCashFlow(model, { ...compiler.cashFlow!, asOf: compiler.cashFlow!.simulationStart });
  if (base.status !== "compiled") throw new Error(JSON.stringify(base.diagnostics));
  const compiled = compileExecutableScenario(model, { scope: "cash_flow", compiled: base.value }, instantHorizon,
    { ...intent, baseScenarioId: rootId });
  if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled.diagnostics));
  const alternativeFingerprint = modeledPayrollKey(resolveScenario([root, compiled.value], alternativeId));
  const run = fixture(2);
  const publishedContext = { ...run.context, scenarioId: rootId };
  const publishedBasis = canonicalSerialize(publishedContext);
  const publishedAlternativeBasis = canonicalSerialize({ ...publishedContext, scenarioId: alternativeId });
  const modelFingerprint = modeledPayrollKey(model);
  const alternative = publishOrdinaryWithdrawal({ ...run, context: { ...run.context, scenarioId: alternativeId } },
    "same-run-published-alternative", { identities: { household: baseline.householdId, person: baseline.personId,
      ira: baseline.sourceAccountId, bank: baseline.destinationAccountId } }).selection;
  const control = { alternatePublished: true, withdrawOnRead: false };
  let alternativeReads = 0;
  registerHouseholdSourceSetPublisher({ publisherId: originalSourceSet.publisherId, select: query => {
    if (query.modelFingerprint !== modelFingerprint || query.householdId !== baseline.householdId ||
        !query.memberIds.includes(baseline.personId)) return undefined;
    const basis = canonicalSerialize(query.context);
    if (basis === publishedBasis)
      return { status: "selected", sources: { retirementCashSource: baseline } };
    if (control.alternatePublished && basis === publishedAlternativeBasis && query.scenarioFingerprint === alternativeFingerprint &&
        (!control.withdrawOnRead || ++alternativeReads < 2))
      return { status: "selected", scenarioFingerprint: alternativeFingerprint, sources: { retirementCashSource: alternative } };
    return undefined;
  } });

  return { model, published, compiler, baseline, intent, originalSourceSet, control, publishedContext };
}
