import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The full local verifier has no CI-read mode. Its default operator entry
// stays separate from the exact, hook-reserved native CI observer command.
if (process.argv.length !== 2) {
  console.error("The full local verifier accepts no arguments.");
  process.exit(2);
}

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "../..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const git = process.platform === "win32" ? "git.exe" : "git";
const quietVitest = path.join(root, "tools", "codex", "quiet-vitest.mjs");
const maxFailureOutput = 8 * 1024;

const runGit = (args) => spawnSync(git, args, {
  cwd: root,
  encoding: "utf8",
  env: process.env,
});

const resolveBranchMergeBase = () => {
  const candidates = [process.env.CODEX_VERIFY_BASE, "origin/main", "main"].filter(Boolean);
  for (const candidate of candidates) {
    const exists = runGit(["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
    if (exists.status !== 0) continue;
    const mergeBase = runGit(["merge-base", candidate, "HEAD"]);
    const value = mergeBase.status === 0 ? mergeBase.stdout.trim() : "";
    if (value) return { candidate, mergeBase: value };
  }
  return undefined;
};

const branchBase = resolveBranchMergeBase();
const gates = [
  { label: "spec", command: npm, args: ["run", "spec:validate"] },
  { label: "architecture", command: npm, args: ["run", "architecture:validate"] },
  { label: "typecheck", command: npm, args: ["run", "typecheck"] },
  { label: "tests", command: process.execPath, args: [quietVitest], compactOutput: true },
  { label: "web-build", command: npm, args: ["run", "build:web"] },
  { label: "working-tree-diff", command: git, args: ["diff", "--check"] },
  { label: "staged-diff", command: git, args: ["diff", "--cached", "--check"] },
  ...(branchBase
    ? [{
      label: `branch-diff (${branchBase.candidate})`,
      command: git,
      args: ["diff", "--check", `${branchBase.mergeBase}...HEAD`],
    }]
    : []),
];

const clip = (value) => {
  const text = String(value ?? "").trim();
  return text.length <= maxFailureOutput
    ? text
    : `${text.slice(0, maxFailureOutput)}\n… output clipped …`;
};

for (const gate of gates) {
  const result = spawnSync(gate.command, gate.args, {
    cwd: root,
    encoding: "utf8",
    env: process.env,
    maxBuffer: 20 * 1024 * 1024,
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();

  if (result.status !== 0) {
    console.error(`FAIL ${gate.label}`);
    if (output) console.error(clip(output));
    else if (result.error) console.error(clip(result.error.stack || result.error.message));
    console.error("\nVerification stopped.");
    process.exit(1);
  }

  if (gate.compactOutput && output.startsWith("PASS vitest — ")) {
    console.log(`PASS tests — ${output.slice("PASS vitest — ".length)}`);
  } else {
    console.log(`PASS ${gate.label}`);
  }
}

if (!branchBase) {
  console.log("SKIP branch-diff — no main/base ref available; working and staged diffs were checked");
}
console.log("\nVERIFIED");
