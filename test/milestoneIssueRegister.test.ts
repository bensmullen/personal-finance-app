import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface IssueRow {
  issue_number: number;
  owner_stage: string;
  blocking_gate: string;
  depends_on: number[];
  spec_requirement_ids: string[];
  scope: string;
}
const registry = JSON.parse(readFileSync(new URL("../docs/development/milestone-issue-register.json", import.meta.url), "utf8")) as {
  schema_version: number;
  stage_gates: Record<string, { stage: string; blocking_transition: string; required_issue_numbers: number[] }>;
  issues: IssueRow[];
  legacy_open_task_reconciliation: { issue_numbers: number[] };
  closed_consolidations: {
    issue_number: number;
    consolidated_into: number;
    closed_as: string;
    original_gate: string;
    retained_requirement: string;
  }[];
};
const roadmap = readFileSync(new URL("../docs/specs/roadmap/post-pr21-implementation-roadmap.md", import.meta.url), "utf8");

describe("issue-backed roadmap traceability", () => {
  it('keeps CI efficiency #224 independent of U1B product performance repair', () => {
    const task = registry.issues.find(row => row.issue_number === 224)!;
    expect(task.owner_stage).toBe('engineering-ci-efficiency');
    expect(task.blocking_gate).toBe('CI_OPTIMIZATION');
    expect(task.depends_on).toEqual([]);
    expect(registry.stage_gates.CI_OPTIMIZATION?.required_issue_numbers).toEqual([224]);
    for (const row of registry.issues) expect(row.depends_on).not.toContain(224);
  });
  it('keeps framework #218 and its Python-hook hotfix #231 independent of product gates', () => {
    const foundation = registry.issues.find(row => row.issue_number === 218)!;
    const hotfix = registry.issues.find(row => row.issue_number === 231)!;
    const recovery = registry.issues.find(row => row.issue_number === 249)!;
    for (const task of [foundation, hotfix, recovery]) {
      expect(task.owner_stage).toBe('engineering-framework-reliability');
      expect(task.blocking_gate).toBe('FRAMEWORK_RELIABILITY');
    }
    expect(foundation.depends_on).toEqual([]);
    expect(hotfix.depends_on).toEqual([218]);
    expect(recovery.depends_on).toEqual([218, 231]);
    const abandonedReceiptRepair = registry.issues.find(row => row.issue_number === 322)!;
    expect(abandonedReceiptRepair.owner_stage).toBe("engineering-framework-reliability-abandoned-receipt");
    expect(abandonedReceiptRepair.blocking_gate).toBe("FRAMEWORK_RELIABILITY");
    expect(abandonedReceiptRepair.depends_on).toEqual([249]);
    expect(registry.stage_gates.FRAMEWORK_RELIABILITY?.required_issue_numbers).toEqual([218, 231, 249, 322, 466]);
    const nativeContinuation = registry.issues.find(row => row.issue_number === 466)!;
    expect(nativeContinuation.owner_stage).toBe("native-codex-ci-repair-continuation-qualification");
    expect(nativeContinuation.blocking_gate).toBe("FRAMEWORK_RELIABILITY");
    expect(nativeContinuation.depends_on).toEqual([322]);
    expect(nativeContinuation.spec_requirement_ids).toEqual(["PFA-PERF-019", "PFA-PERF-021", "PFA-UX-024"]);
    expect(registry.issues.find(row => row.issue_number === 149)?.depends_on).not.toContain(466);
    for (const row of registry.issues.filter(row => ![231, 249].includes(row.issue_number)))
      expect(row.depends_on).not.toContain(218);
    for (const row of registry.issues.filter(row => row.issue_number !== 249)) expect(row.depends_on).not.toContain(231);
    for (const row of registry.issues.filter(row => row.issue_number !== 322)) expect(row.depends_on).not.toContain(249);
    for (const row of registry.issues.filter(row => ![466, 475].includes(row.issue_number))) expect(row.depends_on).not.toContain(322);
    for (const row of registry.issues.filter(row => row.issue_number !== 466)) expect(row.depends_on).not.toContain(466);
    expect(roadmap).toContain("#322");
    for (const candidate of [134, 217]) expect(registry.issues.map(row => row.issue_number)).not.toContain(candidate);
  });
  it("allocates native Goal CI-to-review #475 independently of paused custom #466 and product milestones", () => {
    const nativeGoalCi = registry.issues.find(row => row.issue_number === 475)!;
    expect(nativeGoalCi.owner_stage).toBe("native-codex-goal-ci-review-three-repair-qualification");
    expect(nativeGoalCi.blocking_gate).toBe("NATIVE_GOAL_CI");
    expect(nativeGoalCi.depends_on).toEqual([322]);
    expect(nativeGoalCi.depends_on).not.toContain(466);
    expect(nativeGoalCi.spec_requirement_ids).toEqual(["PFA-PERF-019", "PFA-PERF-021", "PFA-UX-024"]);
    expect(registry.stage_gates.NATIVE_GOAL_CI?.required_issue_numbers).toEqual([475]);
    for (const gate of ["D2", "R11", "D1_U1", "GOAL_FRAMEWORK_P4"]) {
      expect(registry.stage_gates[gate]?.required_issue_numbers).not.toContain(475);
    }
    for (const row of registry.issues.filter(row => row.issue_number !== 475))
      expect(row.depends_on).not.toContain(475);
    const paused = registry.issues.find(row => row.issue_number === 466)!;
    expect(paused.blocking_gate).toBe("FRAMEWORK_RELIABILITY");
  });
  it("registers each private-alpha/U1 issue exactly once with a stable mandatory stage", () => {
    expect(registry.schema_version).toBe(1);
    const ids = registry.issues.map(item => item.issue_number);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of [100, 101, 102, 105, 120, 146, 147, 148, 149]) expect(ids).toContain(id);
    for (const id of [94, 99, 103, 104]) expect(ids).not.toContain(id);
    expect(registry.stage_gates.D1_U1?.required_issue_numbers).toEqual([120, 498, 501]);
    expect(registry.stage_gates.D2?.required_issue_numbers).toEqual([114, 146, 147, 148, 149, 202, 203, 204, 276, 277, 278, 279, 280, 285, 286, 331, 332, 336, 340, 348, 350, 426, 439, 453, 460, 469, 470, 478, 483, 489, 493]);
    const lifecycle = registry.issues.find(row => row.issue_number === 469)!;
    expect(lifecycle.owner_stage).toBe("D2-D-retirement-IRA-529-lifecycle");
    expect(lifecycle.blocking_gate).toBe("D2");
    expect(lifecycle.depends_on).toEqual([146, 147, 148, 278, 331, 348, 426, 439, 453, 460]);
    expect(lifecycle.spec_requirement_ids).toEqual(["PFA-DET-017", "PFA-DET-018", "PFA-DET-022", "PFA-DET-023", "PFA-INV-025", "PFA-INV-026", "PFA-INV-028", "PFA-TAX-015"]);
    const mergedProof = registry.issues.find(row => row.issue_number === 470)!;
    expect(mergedProof.owner_stage).toBe("D2-D-S8-5B-merged-capabilities-proof");
    expect(mergedProof.blocking_gate).toBe("D2");
    expect(mergedProof.depends_on).toEqual([148, 331, 348, 426, 439, 453, 460, 478]);
    expect(mergedProof.spec_requirement_ids).toEqual(["PFA-DET-016", "PFA-DET-019", "PFA-DET-020", "PFA-DET-021", "PFA-DET-023", "PFA-TAX-015"]);
    const productionSource = registry.issues.find(row => row.issue_number === 478)!;
    expect(productionSource.owner_stage).toBe("D2-D-authenticated-source-composition-pension-frontier");
    expect(productionSource.blocking_gate).toBe("D2");
    expect(productionSource.depends_on).toEqual([439, 453, 460, 469]);
    expect(productionSource.spec_requirement_ids).toEqual(["PFA-DET-016", "PFA-DET-019", "PFA-DET-020", "PFA-DET-021", "PFA-DET-023", "PFA-TAX-015"]);
    const normalIntegration = registry.issues.find(row => row.issue_number === 483)!;
    expect(normalIntegration.owner_stage).toBe("D2-D-ordinary-household-normal-worker-preUAT-integration");
    expect(normalIntegration.blocking_gate).toBe("D2");
    expect(normalIntegration.depends_on).toEqual([439, 453, 460, 469, 470, 478]);
    expect(normalIntegration.spec_requirement_ids).toEqual(["PFA-DET-016", "PFA-DET-017", "PFA-DET-018", "PFA-DET-019", "PFA-DET-020", "PFA-DET-021", "PFA-DET-022", "PFA-DET-023", "PFA-TAX-015", "PFA-INS-013"]);
    expect(registry.issues.find(row => row.issue_number === 149)?.depends_on).toContain(483);
    const normalD2Ui = registry.issues.find(row => row.issue_number === 489)!;
    expect(normalD2Ui.owner_stage).toBe("D2-D-normal-user-A-B-C-frontend-integration");
    expect(normalD2Ui.blocking_gate).toBe("D2");
    expect(normalD2Ui.depends_on).toEqual([439, 453, 460, 469, 470, 478, 483]);
    expect(normalD2Ui.spec_requirement_ids).toEqual(["PFA-DET-016", "PFA-DET-017", "PFA-DET-018", "PFA-DET-019", "PFA-DET-020", "PFA-DET-021", "PFA-DET-022", "PFA-DET-023", "PFA-TAX-015", "PFA-INS-013", "PFA-UX-015", "PFA-UX-016", "PFA-UX-017", "PFA-UX-018", "PFA-UX-019", "PFA-UX-020"]);
    expect(registry.issues.find(row => row.issue_number === 149)?.depends_on).toContain(489);
    const forecastRecovery = registry.issues.find(row => row.issue_number === 493)!;
    expect(forecastRecovery.owner_stage).toBe("D2-D-U1-forecast-validation-and-recovery");
    expect(forecastRecovery.blocking_gate).toBe("D2");
    expect(forecastRecovery.depends_on).toEqual([]);
    expect(registry.issues.find(row => row.issue_number === 120)?.depends_on).toContain(493);
    const derivedFacts = registry.issues.find(row => row.issue_number === 498)!;
    expect(derivedFacts.owner_stage).toBe("U1B-forecast-derived-financial-facts-and-overrides");
    expect(derivedFacts.blocking_gate).toBe("D1_U1");
    expect(derivedFacts.depends_on).toEqual([]);
    expect(registry.issues.find(row => row.issue_number === 120)?.depends_on).toContain(498);
    const forwardRoth = registry.issues.find(row => row.issue_number === 501)!;
    expect(forwardRoth.owner_stage).toBe("U1B-UAT-Roth-401k-modeled-plan-assumptions");
    expect(forwardRoth.blocking_gate).toBe("D1_U1");
    expect(forwardRoth.depends_on).toEqual([498]);
    expect(registry.issues.find(row => row.issue_number === 120)?.depends_on).toContain(501);
    expect(registry.issues.find(row => row.issue_number === 149)?.depends_on).toContain(493);
    expect(mergedProof.depends_on).not.toContain(469);
    expect(lifecycle.depends_on).not.toContain(470);
    expect(registry.issues.find(row => row.issue_number === 149)?.depends_on).toEqual(expect.arrayContaining([469, 470]));
    const a1 = registry.issues.find(row => row.issue_number === 453)!;
    expect(a1.owner_stage).toBe("D2-D-A1-SSA-DB-pension-integration");
    expect(a1.blocking_gate).toBe("D2");
    expect(a1.depends_on).toEqual([146, 277, 336, 426, 439]);
    expect(a1.spec_requirement_ids).toEqual(["PFA-DET-016", "PFA-DET-023", "PFA-TAX-015"]);
    const b2 = registry.issues.find(row => row.issue_number === 460)!;
    expect(b2.owner_stage).toBe("D2-D-B2-TIPS-SeriesEE-physical-settlement");
    expect(b2.blocking_gate).toBe("D2");
    expect(b2.depends_on).toEqual([147, 332, 348, 426, 439, 453]);
    expect(b2.spec_requirement_ids).toEqual(["PFA-DET-021", "PFA-DET-023", "PFA-INV-027", "PFA-TAX-015"]);
    expect(b2.depends_on).not.toContain(350);
    expect(b2.depends_on).not.toContain(120);
    const healthIntegration = registry.issues.find(row => row.issue_number === 439)!;
    expect(healthIntegration.owner_stage).toBe("D2-D-integrated-C1-C3-health-payroll-FSA");
    expect(healthIntegration.blocking_gate).toBe("D2");
    expect(healthIntegration.depends_on).toContain(426);
    expect(healthIntegration.depends_on).not.toContain(120);
    expect(healthIntegration.depends_on).not.toContain(350);
    expect(registry.issues.find(row => row.issue_number === 149)?.depends_on).toContain(439);
    const fixedLoanPrerequisite = registry.issues.find(row => row.issue_number === 340)!;
    expect(fixedLoanPrerequisite.owner_stage).toBe("D2-D-S8-5A-fixed-loan-original-bank-servicing-prerequisite");
    expect(fixedLoanPrerequisite.blocking_gate).toBe("D2");
    expect(fixedLoanPrerequisite.depends_on).toEqual([276, 285, 286]);
    expect(registry.issues.find(row => row.issue_number === 331)?.depends_on).toContain(340);
    const historyEfficiency = registry.issues.find(row => row.issue_number === 348)!;
    expect(historyEfficiency.owner_stage).toBe("D2-D-S8-5A-proportional-source-history-admission-prerequisite");
    expect(historyEfficiency.blocking_gate).toBe("D2");
    expect(historyEfficiency.depends_on).toContain(340);
    expect(historyEfficiency.depends_on).toContain(336);
    expect(registry.issues.find(row => row.issue_number === 331)?.depends_on).toContain(348);
    expect(roadmap).toContain("#348");
    const liveRetirement = registry.issues.find(row => row.issue_number === 350)!;
    expect(liveRetirement.owner_stage).toBe("D2-D-retirement-live-original-frontier-and-repeated-funded-RMD-scalability");
    expect(liveRetirement.blocking_gate).toBe("D2");
    expect(liveRetirement.depends_on).toContain(348);
    expect(registry.issues.find(row => row.issue_number === 331)?.depends_on).not.toContain(350);
    expect(roadmap).toContain("#350");
    // The register describes stable outcomes. File authorization and live task state belong to GitHub V3 issues.
    for (const row of registry.issues) {
      expect(row.scope).not.toMatch(/\bsrc\/|\btest\/(?:[\w-]+\/|[^ ]+\.(?:ts|tsx|js|mjs))|ALLOWED_PATHS|TARGET_BRANCH|PFM_TASK_V3/);
    }
    for (const id of [146, 147, 148]) expect(registry.issues.find(row => row.issue_number === id)?.depends_on).not.toContain(120);
    expect(registry.issues.find(row => row.issue_number === 149)?.depends_on).toContain(120);
    for (const row of registry.issues) {
      expect(Number.isSafeInteger(row.issue_number) && row.issue_number > 0).toBe(true);
      expect(row.owner_stage.trim()).not.toBe("");
      expect(row.scope.trim()).not.toBe("");
      expect(row.spec_requirement_ids.length).toBeGreaterThan(0);
      expect(Object.hasOwn(registry.stage_gates, row.blocking_gate)).toBe(true);
      for (const d of row.depends_on) expect(ids).toContain(d);
      expect(row.depends_on).not.toContain(row.issue_number);
    }
  });
  it("keeps issue-to-gate relationships bidirectional, nonduplicated and acyclic", () => {
    for (const [gate, rule] of Object.entries(registry.stage_gates)) {
      expect(rule.stage).not.toBe("");
      expect(rule.blocking_transition).not.toBe("");
      expect(new Set(rule.required_issue_numbers).size).toBe(rule.required_issue_numbers.length);
      expect(rule.required_issue_numbers.slice().sort((a,b) => a-b)).toEqual(registry.issues.filter(x => x.blocking_gate === gate).map(x => x.issue_number).sort((a,b) => a-b));
    }
    const lookup = new Map(registry.issues.map(x => [x.issue_number, x]));
    const visit = (id: number, active: Set<number>, complete: Set<number>) => {
      if (complete.has(id)) return;
      expect(active.has(id), `Dependency cycle involving #${id}`).toBe(false);
      active.add(id);
      for (const d of lookup.get(id)?.depends_on ?? []) visit(d, active, complete);
      active.delete(id);
      complete.add(id);
    };
    const complete = new Set<number>();
    for (const row of registry.issues) visit(row.issue_number, new Set<number>(), complete);
  });
  it("keeps consolidated historical issues linked to surviving gate owners", () => {
    const merges = new Map(registry.closed_consolidations.map(x => [x.issue_number, x.consolidated_into]));
    // Preserve historical provenance while resolving through superseded owners.
    expect(merges.get(99)).toBe(94);
    expect(merges.get(94)).toBe(120);
    expect(merges.get(104)).toBe(100);
    expect(merges.get(103)).toBe(146);
    const ids = new Set(registry.issues.map(x => x.issue_number));
    expect(merges.size).toBe(registry.closed_consolidations.length);
    for (const merger of registry.closed_consolidations) {
      expect(["duplicate", "superseded"]).toContain(merger.closed_as);
      if (merger.issue_number === 94) expect(merger.closed_as).toBe("superseded");
      expect(ids.has(merger.issue_number)).toBe(false);
      expect(merger.retained_requirement.trim()).not.toBe("");
      const visited = new Set<number>([merger.issue_number]);
      let owner = merger.consolidated_into;
      while (!ids.has(owner)) {
        expect(visited.has(owner), `Consolidation cycle involving #${owner}`).toBe(false);
        visited.add(owner);
        expect(merges.has(owner), `No surviving gate owner for #${merger.issue_number}`).toBe(true);
        owner = merges.get(owner)!;
      }
      expect(registry.issues.find(x => x.issue_number === owner)?.blocking_gate).toBe(merger.original_gate);
      expect(roadmap).toContain(`#${merger.issue_number}`);
      expect(roadmap).toContain(`#${merger.consolidated_into}`);
      expect(roadmap).toContain(`#${owner}`);
    }
  });
  it("records the planned live gate in the controlled roadmap and keeps historical cleanup separate", () => {
    expect(roadmap).toContain("milestone-issue-register.json");
    for (const gate of ["D1_U1", "D2", "R11"]) expect(roadmap).toContain(gate);
    // The complete per-issue inventory is enforced by the register and live-issue workflow, not roadmap prose.
    for (const id of [120, 146, 147, 148, 149, 100, 101, 102, 105, 108]) expect(roadmap).toContain(`#${id}`);
    const historic = registry.legacy_open_task_reconciliation.issue_numbers;
    expect(new Set(historic).size).toBe(historic.length);
    for (const number of historic) expect(registry.issues.map(item => item.issue_number)).not.toContain(number);
  });
});
