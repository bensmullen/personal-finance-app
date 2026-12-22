import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const planner = fileURLToPath(new URL("../tools/ci/verification-plan.mjs", import.meta.url));
const { runSelfTests } = await import(new URL("../tools/validate-architecture.mjs", import.meta.url).href);
const { runNavigationSelfTests, validateNavigationRepository } =
  await import(new URL("../tools/validate-agent-navigation.mjs", import.meta.url).href);

describe("agent navigation foundation", () => {
  it("preserves historical boundaries and exercises instruction and nonstatic reference regressions", () => {
    runSelfTests();
    runNavigationSelfTests();
  });

  it("checks the real tracked instruction chains and navigation targets", async () => {
    expect(await validateNavigationRepository(root)).toEqual([]);
  });

  it("routes guidance-only changes and UI-only imports to architecture without adding browser work to guidance", () => {
    const directory = mkdtempSync(join(tmpdir(), "pfm-navigation-routing-"));
    const git = (...args: string[]): string => execFileSync("git", args,
      { cwd: directory, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim();
    const commit = () => {
      git("add", ".");
      git("-c", "user.name=PFM Test", "-c", "user.email=pfm@example.test", "commit", "-qm", "fixture");
    };
    try {
      git("init", "-q");
      writeFileSync(join(directory, "baseline.txt"), "baseline"); commit();
      for (const file of ["AGENTS.md", "ui/AGENTS.md", "src/simulation/AGENTS.md", "AGENTS.override.md",
        ".codex/config.toml", "docs/development/agent-operating-policy.md",
        "docs/development/repository-navigation.md", "tools/validate-agent-navigation.mjs",
        "ui/View.tsx", "docs/notes.md"]) {
        const base = git("rev-parse", "HEAD");
        mkdirSync(dirname(join(directory, file)), { recursive: true });
        writeFileSync(join(directory, file), "routing fixture\n"); commit();
        const result = execFileSync(process.execPath, [planner, "--base", base, "--head", "HEAD"], {
          cwd: directory, encoding: "utf8", timeout: 5000,
          env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" },
        });
        const { gates } = JSON.parse(result) as { gates: Record<string, boolean> };
        expect(gates.architecture, file).toBe(file !== "docs/notes.md");
        expect(gates.e2e, file).toBe(file === "ui/View.tsx");
        expect(gates.tooling, file).toBe(!["ui/View.tsx", "docs/notes.md"].includes(file));
        expect(gates.feasibility, file).toBe(false);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);
});
