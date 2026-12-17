import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

const rootGuide = "AGENTS.md";
const navigation = "docs/development/repository-navigation.md";
const configPath = ".codex/config.toml";
const guideName = /(^|\/)AGENTS\.md$/;
const required = [navigation, "docs/development/agent-operating-policy.md",
  "docs/development/handoff-authoring-policy.md", "docs/development/verification-policy.md",
  "docs/development/agent-learning-policy.md", "docs/development/agent-lessons.json",
  "docs/development/milestone-issue-policy.md", "docs/spec-manifest.json"];
const text = (value) => Buffer.isBuffer(value) ? value.toString("utf8") : value ?? "";
const bytes = (value) => Buffer.byteLength(value ?? "", "utf8");
const inside = (value) => value !== ".." && !value.startsWith("../") && !path.posix.isAbsolute(value);

// Plain inline Markdown links only, for two deliberately small entry documents.
// This is a tracked-path check, not a Markdown renderer or remote-link crawler.
function localLinks(file, source) {
  const links = [];
  for (const match of source.matchAll(/\[[^\]\n]*\]\(([^\s)]+)\)/g)) {
    const href = match[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) continue;
    const target = href.split("#")[0];
    links.push(path.posix.isAbsolute(target) ? target :
      path.posix.normalize(path.posix.join(path.posix.dirname(file), target)).replace(/\/$/, ""));
  }
  return links;
}

export function instructionChain(paths, cwd = ".") {
  const directory = path.posix.normalize(cwd);
  assert(inside(directory), "instruction directory must be repository-relative");
  return [...paths].filter((file) => {
    if (!guideName.test(file)) return false;
    const parent = path.posix.dirname(file);
    return parent === "." || directory === parent || directory.startsWith(parent + "/");
  }).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

// Pure, offline repository-policy check. It never inspects native/global config,
// executes Codex, grants writes, or treats a checked-in file as proof of delivery.
export function validateNavigation(paths, contents, config) {
  const errors = [];
  if ([...paths].some((file) => typeof file !== "string" || !file || !inside(file) ||
      file.split("/").some((part) => part === "." || part === ".." || part === "")))
    return { errors: ["invalid tracked navigation path"], limit: null, chains: [] };
  const topLevel = text(config).split(/^\s*\[/m)[0];
  const limits = [...topLevel.matchAll(/^\s*project_doc_max_bytes\s*=\s*(\d+)\s*(?:#.*)?$/gm)];
  const limit = limits.length === 1 ? Number(limits[0][1]) : NaN;
  if (!Number.isSafeInteger(limit) || limit <= 0) errors.push("instruction budget missing or invalid");
  // New discovery configuration needs an explicit checker update, not a false PASS.
  if (/^\s*(?:project_doc_fallback_filenames|project_root_markers)\s*=/m.test(text(config)) ||
      [...paths].some((file) => /(^|\/)AGENTS\.override\.md$/.test(file)))
    errors.push("unsupported instruction discovery override/fallback configuration");
  if ((text(config).match(/^\s*project_doc_max_bytes\s*=/gm) ?? []).length !== 1)
    errors.push("ambiguous instruction budget assignment");
  for (const file of [rootGuide, navigation, ...required])
    if (!paths.has(file)) errors.push(`required navigation target missing: ${file}`);
  for (const file of [rootGuide, navigation])
    if (!bytes(contents.get(file))) errors.push(`navigation entry empty or unreadable: ${file}`);

  const directories = new Set(["."]);
  for (const file of paths) {
    for (let parent = path.posix.dirname(file); parent !== "."; parent = path.posix.dirname(parent))
      directories.add(parent);
  }
  const rootTargets = new Set(localLinks(rootGuide, text(contents.get(rootGuide))));
  for (const target of required)
    if (!rootTargets.has(target)) errors.push(`root guidance route missing: ${target}`);
  for (const file of [rootGuide, navigation]) {
    for (const target of localLinks(file, text(contents.get(file))))
      if (!inside(target) || (!paths.has(target) && !directories.has(target)))
        errors.push(`broken navigation link: ${file} -> ${target}`);
  }
  const chains = [];
  // Every directory without a guide has the same chain as its nearest guide.
  for (const guide of [...paths].filter((file) => guideName.test(file)).sort()) {
    if (!bytes(contents.get(guide))) errors.push(`instruction file empty or unreadable: ${guide}`);
    const cwd = path.posix.dirname(guide);
    const chain = instructionChain(paths, cwd);
    const total = chain.reduce((sum, file) => sum + bytes(contents.get(file)), 0) + Math.max(0, chain.length - 1) * 2;
    chains.push({ cwd, files: chain, bytes: total });
    if (Number.isSafeInteger(limit) && total > limit)
      errors.push(`instruction budget exceeded: ${cwd}: ${total} > ${limit} bytes`);
  }
  return { errors: [...new Set(errors)].sort(), limit: Number.isSafeInteger(limit) ? limit : null, chains };
}

export async function validateNavigationRepository(root) {
  try {
    const raw = execFileSync("git", ["--no-optional-locks", "-C", root, "ls-files", "-z"],
      { timeout: 5000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    const names = raw.toString("utf8").split("\0");
    assert(names.pop() === "", "unterminated tracked inventory");
    assert(names.length <= 5000 && names.every((name) => inside(name)), "invalid tracked inventory");
    const paths = new Set(names);
    const wanted = new Set([configPath, rootGuide, navigation, ...names.filter((name) => guideName.test(name))]);
    const contents = new Map();
    let totalBytes = 0;
    for (const file of wanted) {
      const absolute = path.join(root, file);
      const stat = await lstat(absolute);
      assert(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 128 * 1024, "invalid navigation input");
      const value = await readFile(absolute);
      totalBytes += value.length;
      assert(value.length <= 128 * 1024 && totalBytes <= 2 * 1024 * 1024, "oversized navigation input");
      contents.set(file, value);
    }
    return validateNavigation(paths, contents, contents.get(configPath)).errors;
  } catch {
    return ["navigation inventory/configuration/guidance unavailable; no instruction-delivery claim"];
  }
}

export function runNavigationSelfTests() {
  const contents = new Map([
    [rootGuide, required.map((file) => `[route](${file})`).join("\n")],
    [navigation, "[source](../../src/application/a.ts)"],
    ["src/application/AGENTS.md", "Application rules."],
    ["src/application/child/AGENTS.md", "Child rules."],
    ["src/application-other/AGENTS.md", "Sibling rules."],
  ]);
  const paths = new Set([...required, ...contents.keys(), "src/application/a.ts"]);
  const config = "project_doc_max_bytes = 12288\n[features]\nhooks = true\n";
  const check = (p = paths, c = contents, cfg = config) => validateNavigation(p, c, cfg);
  assert.deepEqual(check().errors, []);
  assert(check(new Set(["../outside"])).errors.includes("invalid tracked navigation path"));
  assert.deepEqual(instructionChain(paths), [rootGuide]);
  assert.deepEqual(instructionChain(paths, "src/application/child/deeper"),
    [rootGuide, "src/application/AGENTS.md", "src/application/child/AGENTS.md"]);
  assert(!instructionChain(paths, "src/application-other").includes("src/application/AGENTS.md"));
  const rootBytes = bytes(contents.get(rootGuide));
  const exact = new Map(contents);
  exact.set("src/application/AGENTS.md", "x".repeat(12288 - rootBytes - 2));
  const flat = new Set([...paths].filter((file) => !file.startsWith("src/application/child/")));
  assert.deepEqual(check(flat, exact).errors, []);
  exact.set("src/application/AGENTS.md", text(exact.get("src/application/AGENTS.md")) + "é");
  assert(check(flat, exact).errors.some((error) => error.includes("12290 > 12288")));
  const oversized = new Map(contents).set(rootGuide, "x".repeat(12289));
  assert(check(paths, oversized).errors.some((error) => error.includes("budget exceeded: .:")));
  const missing = new Set(paths); missing.delete("src/application/a.ts");
  assert(check(missing).errors.some((error) => error.includes("broken navigation link")));
  assert(check(paths, new Map(contents).set(rootGuide, "No routes")).errors.some((error) => error.includes("route missing")));
  assert(check(paths, new Map(contents).set(navigation, "")).errors.some((error) => error.includes("empty or unreadable")));
  assert(check(paths, contents, config + "project_doc_max_bytes = 99999\n").errors.some((error) => error.includes("ambiguous")));
  assert(check(paths, contents, "# project_doc_max_bytes = 12288\n").errors.some((error) => error.includes("budget missing")));
  assert(check(new Set([...paths, "src/application/AGENTS.override.md"])).errors.some((error) => error.includes("unsupported")));
  assert(check(paths, contents, 'project_doc_fallback_filenames = ["TEAM.md"]\n' + config).errors.some((error) => error.includes("unsupported")));
  assert(check(paths, new Map(contents).set(navigation, "[escape](../../../outside)")).errors.some((error) => error.includes("broken")));
  assert.deepEqual(check(paths, new Map(contents).set(navigation, "[directory](../../src/application/) [external](https://example.invalid) [section](#local)")).errors, []);
}
