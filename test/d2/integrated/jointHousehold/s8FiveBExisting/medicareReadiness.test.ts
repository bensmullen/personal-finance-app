import { expect, it } from "vitest";
import { compileHouseholdKernelForRun } from "../../../../../src/application/householdProjection.js";
import { isMixedMedicareAuthorityParticipant } from "../../../../../src/state/index.js";
import { medicareRouteRunScopeVersion, prepareMedicareRouteMonthDescriptor, readMedicareRouteRunScope }
  from "../../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { createRunContext, runId, scenarioId } from "../../../../../src/simulation/run.js";
import { USD } from "../../../../../src/values/index.js";
import { nativeMonthBook } from "../../medicareRoutes/nativeMonthScenario.js";
import { uuid } from "../../medicareBank/scenario.js";
import { at, draft, family, request, start } from "./household.js";

it("requires explicit mixed Medicare selection even with complete matching publishers installed", () => {
  const identity = runId(uuid(8830));
  const run = { runId: identity, scenarioId: scenarioId(family.scenario), asOf: at(start), dataCutoff: at(start),
    simulationStart: at(start), simulationEnd: at("2026-02-01") };
  const runContext = createRunContext({ ...run, baseCurrency: USD });
  const book = nativeMonthBook({ publishRunScopes: true, commonRunId: identity });
  const january = book.author("2026-01", [{ gross: "1000.01", ssaParts: ["part_b"],
    base: { part_b: "77.29", part_d: "44.13" }, surcharge: { b: "0", d: "0" } },
  { award: false, elected: ["part_a"], base: { part_a: "21.09" } }]);
  book.install();
  const { descriptor } = prepareMedicareRouteMonthDescriptor(january.input);
  expect(descriptor.ssa).toHaveLength(1);
  expect(descriptor.bank).toHaveLength(2);
  book.publishScope(identity, [{ version: medicareRouteRunScopeVersion, sourceId: "cedar-opt-in-medicare",
    issuer: "cedar-synthetic-medicare-run-catalog", revisionId: "1", status: "active",
    publishedAt: at("2025-12-15"), knownAt: at("2025-12-15"),
    selection: { ...run, householdId: family.household, baseCurrency: "USD",
      months: [{ monthKey: descriptor.monthKey, descriptorDigest: descriptor.digest }] },
  }]);
  const scope = readMedicareRouteRunScope(runContext).reference;
  expect(scope).toBeDefined();
  const model = draft();
  const standard = request(model, 1, identity, { asOf: start, dataCutoff: start }).request;
  const optIn = request(model, 1, identity, { asOf: start, dataCutoff: start,
    benefitSources: { mixedMedicare: { scope: scope!, descriptors: [descriptor] } },
  }).request;
  expect(standard.compiler.benefitSources?.mixedMedicare).toBeUndefined();
  expect(optIn.compiler.benefitSources?.mixedMedicare?.descriptors[0]?.digest).toBe(descriptor.digest);
  const unselected = compileHouseholdKernelForRun(model, standard.compiler, runContext);
  expect(unselected).toMatchObject({ status: "unsupported",
    diagnostics: [expect.objectContaining({ code: "HOUSEHOLD_MULTI_MEMBER_UNSUPPORTED" })] });
  const selected = compileHouseholdKernelForRun(model, optIn.compiler, runContext);
  if (selected.status !== "compiled") throw new Error(JSON.stringify(selected.diagnostics));
  expect(selected.value.executable.participants?.some(isMixedMedicareAuthorityParticipant)).toBe(true);
});
