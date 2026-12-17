import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { runNavigationSelfTests, validateNavigationRepository } from "./validate-agent-navigation.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const defaultRoot = path.resolve(path.dirname(scriptPath), "..");

const engineModules = new Set([
  "accounting",
  "dependencies",
  "diagnostics",
  "funding",
  "identity",
  "lineage",
  "model",
  "primitives",
  "rules",
  "semantics",
  "simulation",
  "state",
  "statements",
  "time",
  "valuation",
  "values",
]);
const lowerModules = new Set(
  [...engineModules].filter((name) => name !== "simulation"),
);
const facadeFiles = new Set([
  "src/accounting.ts",
  "src/diagnostics.ts",
  "src/funding.ts",
  "src/identity.ts",
  "src/kernel.ts",
  "src/lineage.ts",
  "src/modelVersion.ts",
  "src/provenance.ts",
  "src/run.ts",
  "src/semantics.ts",
  "src/state.ts",
  "src/time.ts",
  "src/values.ts",
  "src/version.ts",
  "src/verticalSlice1.ts",
  "src/verticalSlice2.ts",
  "src/verticalSlice3.ts",
  "src/verticalSlice4.ts",
]);
const unambiguousBrowserGlobals = new Set([
  "window",
  "HTMLElement",
  "HTMLInputElement",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "navigator",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
]);
const documentMembers = new Set([
  "body",
  "createElement",
  "getElementById",
  "querySelector",
  "querySelectorAll",
]);
const compilerOwnedVs2Shapes = new Set([
  "VerticalSlice2Input",
  "RecurringIncomeStream",
  "RecurringExpenseStream",
  "ScheduledCashFlowEvent",
]);
const vs2ContractTargets = new Set([
  "src/simulation/verticalSlice2.ts",
  "src/verticalSlice2.ts",
]);
const compilerOwnedVs4Shapes = new Set([
  "VerticalSlice4Input",
  "FixedAmortizingLoan",
  "ExtraPrincipalPayment",
]);
const vs4ContractTargets = new Set([
  "src/simulation/verticalSlice4.ts",
  "src/verticalSlice4.ts",
]);

const normalized = (value) => value.split(path.sep).join("/");

const moduleName = (file) => {
  const match = /^src\/([^/]+)\//.exec(file);
  return match && engineModules.has(match[1]) ? match[1] : undefined;
};

const isApplicationModule = (file) => file.startsWith("src/application/");
const isCompilerModule = (file) => file.startsWith("src/application/compiler/");
const isUiModule = (file) => file.startsWith("app/") || file.startsWith("ui/");

const isRuntimeImport = (node) => {
  if (ts.isImportDeclaration(node)) {
    if (!node.importClause) return true;
    if (node.importClause.isTypeOnly) return false;
    if (
      node.importClause.name ||
      (node.importClause.namedBindings &&
        ts.isNamespaceImport(node.importClause.namedBindings))
    )
      return true;
    return (
      node.importClause.namedBindings?.elements.some(
        (element) => !element.isTypeOnly,
      ) ?? false
    );
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return false;
    if (!node.exportClause || ts.isNamespaceExport(node.exportClause))
      return true;
    return node.exportClause.elements.some((element) => !element.isTypeOnly);
  }
  return false;
};

const resolveImport = (fromFile, specifier, files) => {
  if (!specifier.startsWith(".")) return undefined;
  const raw = path.posix.normalize(
    path.posix.join(path.posix.dirname(fromFile), specifier),
  );
  if (files.has(raw)) return raw;
  const stem = raw.replace(/\.js$/, "");
  for (const candidate of [
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}/index.ts`,
    `${stem}/index.tsx`,
  ]) {
    if (files.has(candidate)) return candidate;
  }
  return undefined;
};

const importDeclarations = (sourceFile) =>
  sourceFile.statements.filter(
    (node) =>
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier),
  );

// Match scope-discovery's non-declaration syntax forms without changing that
// coordinator's versioned graph or treating its advisory evidence as authority.
function additionalReferences(sourceFile) {
  const references = [];
  const add = (expression, runtime, namespace = false, symbol) =>
    references.push({ expression, runtime, namespace, symbol });
  const visit = (node) => {
    if (ts.isImportTypeNode(node)) {
      let qualifier = node.qualifier;
      while (qualifier && ts.isQualifiedName(qualifier)) qualifier = qualifier.left;
      add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined,
        false, !qualifier, qualifier?.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, !node.isTypeOnly, true);
    } else if (ts.isCallExpression(node)) {
      const target = node.expression;
      if (target.kind === ts.SyntaxKind.ImportKeyword ||
          ts.isIdentifier(target) && target.text === "require" ||
          ts.isPropertyAccessExpression(target) && target.getText(sourceFile) === "module.require") {
        add(node.arguments[0], true, true);
      } else if (ts.isPropertyAccessExpression(target) && target.getText(sourceFile) === "require.resolve") {
        add(node.arguments[0], true);
      }
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" &&
        node.arguments?.[1]?.getText(sourceFile) === "import.meta.url") {
      add(node.arguments[0], true);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return references;
}

const cycleErrors = (graph) => {
  const errors = [];
  const visiting = new Set();
  const visited = new Set();
  const stack = [];
  const reported = new Set();
  const visit = (file) => {
    if (visiting.has(file)) {
      const start = stack.indexOf(file);
      const cycle = [...stack.slice(start), file];
      const key = [...new Set(cycle.slice(0, -1))].sort().join("|");
      if (!reported.has(key)) {
        reported.add(key);
        errors.push(`runtime import cycle: ${cycle.join(" -> ")}`);
      }
      return;
    }
    if (visited.has(file)) return;
    visiting.add(file);
    stack.push(file);
    for (const target of graph.get(file) ?? []) visit(target);
    stack.pop();
    visiting.delete(file);
    visited.add(file);
  };
  for (const file of [...graph.keys()].sort()) visit(file);
  return errors;
};

export function validateSources(sourceFiles) {
  const files = new Map(
    [...sourceFiles].map(([name, source]) => [normalized(name), source]),
  );
  const errors = [];
  const graph = new Map([...files.keys()].map((file) => [file, new Set()]));

  for (const [file, source] of files) {
    const sourceFile = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const owner = moduleName(file);
    const application = isApplicationModule(file);
    const ui = isUiModule(file);

    if (facadeFiles.has(file)) {
      for (const statement of sourceFile.statements) {
        if (
          !ts.isImportDeclaration(statement) &&
          !ts.isExportDeclaration(statement) &&
          !ts.isInterfaceDeclaration(statement) &&
          !ts.isTypeAliasDeclaration(statement)
        ) {
          errors.push(`compatibility facade contains implementation: ${file}`);
          break;
        }
      }
    }

    const checkDependency = (target, runtime, eager) => {
      if (owner && target && facadeFiles.has(target)) {
        errors.push(
          `engine implementation imports compatibility facade: ${file} -> ${target}`,
        );
      }
      if (owner && target?.startsWith("src/application/")) {
        errors.push(`engine-to-application import: ${file} -> ${target}`);
      }
      if (
        application &&
        (target && isUiModule(target) || target === "src/webApp.ts" || target?.includes("/web/"))
      ) {
        errors.push(`application-to-UI import: ${file} -> ${target}`);
      }
      if (ui && target && !isUiModule(target) && !isApplicationModule(target)) {
        errors.push(`UI-to-engine import: ${file} -> ${target}`);
      }
      if (!runtime) return;
      if (target && eager) graph.get(file).add(target);
      if (owner && target && isUiModule(target)) {
        errors.push(`engine-to-UI import: ${file} -> ${target}`);
      }
      if (owner && (target === "src/webApp.ts" || target?.includes("/web/"))) {
        errors.push(`engine-to-UI import: ${file} -> ${target}`);
      }
      if (
        owner &&
        lowerModules.has(owner) &&
        target?.startsWith("src/simulation/")
      ) {
        errors.push(`lower-module-to-simulation import: ${file} -> ${target}`);
      }
      if (
        owner === "primitives" &&
        (target?.startsWith("src/accounting/") ||
          target?.startsWith("src/state/"))
      ) {
        errors.push(
          `primitive-authority-boundary import: ${file} -> ${target}`,
        );
      }
    };

    for (const declaration of importDeclarations(sourceFile)) {
      const specifier = declaration.moduleSpecifier.text;
      const target = resolveImport(file, specifier, files);
      if (
        application &&
        !isCompilerModule(file) &&
        target && vs2ContractTargets.has(target)
      ) {
        if (ts.isImportDeclaration(declaration)) {
          const bindings = declaration.importClause?.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings))
            errors.push(
              `application imports compiler-owned VS2 translation namespace: ${file}`,
            );
          if (bindings && ts.isNamedImports(bindings))
            for (const element of bindings.elements) {
              const importedName =
                element.propertyName?.text ?? element.name.text;
              if (compilerOwnedVs2Shapes.has(importedName))
                errors.push(
                  `application imports compiler-owned VS2 translation shape ${importedName}: ${file}`,
                );
            }
        } else {
          if (
            !declaration.exportClause ||
            ts.isNamespaceExport(declaration.exportClause)
          )
            errors.push(
              `application re-exports compiler-owned VS2 translation namespace: ${file}`,
            );
          else
            for (const element of declaration.exportClause.elements) {
              const exportedSourceName =
                element.propertyName?.text ?? element.name.text;
              if (compilerOwnedVs2Shapes.has(exportedSourceName))
                errors.push(
                  `application re-exports compiler-owned VS2 translation shape ${exportedSourceName}: ${file}`,
                );
            }
        }
      }
      if (
        application &&
        !isCompilerModule(file) &&
        target && vs4ContractTargets.has(target)
      ) {
        if (ts.isImportDeclaration(declaration)) {
          const bindings = declaration.importClause?.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings))
            errors.push(
              `application imports compiler-owned VS4 translation namespace: ${file}`,
            );
          if (bindings && ts.isNamedImports(bindings))
            for (const element of bindings.elements) {
              const importedName = element.propertyName?.text ?? element.name.text;
              if (compilerOwnedVs4Shapes.has(importedName))
                errors.push(
                  `application imports compiler-owned VS4 translation shape ${importedName}: ${file}`,
                );
            }
        } else if (
          !declaration.exportClause ||
          ts.isNamespaceExport(declaration.exportClause)
        ) {
          errors.push(
            `application re-exports compiler-owned VS4 translation namespace: ${file}`,
          );
        } else {
          for (const element of declaration.exportClause.elements) {
            const exportedSourceName = element.propertyName?.text ?? element.name.text;
            if (compilerOwnedVs4Shapes.has(exportedSourceName))
              errors.push(
                `application re-exports compiler-owned VS4 translation shape ${exportedSourceName}: ${file}`,
              );
          }
        }
      }
      checkDependency(target, isRuntimeImport(declaration), true);
    }

    for (const reference of additionalReferences(sourceFile)) {
      const { expression, runtime, namespace, symbol } = reference;
      if (!expression || !ts.isStringLiteralLike(expression)) {
        errors.push(`unresolved module reference: ${file}`);
        continue;
      }
      const target = resolveImport(file, expression.text, files);
      if (application && !isCompilerModule(file)) {
        for (const [targets, shapes, name] of [
          [vs2ContractTargets, compilerOwnedVs2Shapes, "VS2"],
          [vs4ContractTargets, compilerOwnedVs4Shapes, "VS4"],
        ]) {
          if (targets.has(target) && (namespace || shapes.has(symbol)))
            errors.push(`application imports compiler-owned ${name} translation ${namespace ? "namespace" : "shape " + symbol}: ${file}`);
        }
      }
      // Deferred imports, runtime addresses and require calls do not prove
      // synchronous module-initialization cycles. They still obey layer rules.
      checkDependency(target, runtime, false);
    }

    if (owner || application) {
      const visit = (node) => {
        if (ts.isIdentifier(node)) {
          const parent = node.parent;
          const browserUse =
            unambiguousBrowserGlobals.has(node.text) ||
            (node.text === "fetch" &&
              ts.isCallExpression(parent) &&
              parent.expression === node) ||
            (node.text === "location" &&
              ts.isPropertyAccessExpression(parent) &&
              parent.expression === node) ||
            (node.text === "document" &&
              ts.isPropertyAccessExpression(parent) &&
              parent.expression === node &&
              documentMembers.has(parent.name.text));
          if (browserUse)
            errors.push(
              `browser global ${node.text} used in ${application ? "application" : "engine"} module: ${file}`,
            );
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
  }

  errors.push(...cycleErrors(graph));
  return [...new Set(errors)].sort();
}

async function readTypeScriptFiles(root) {
  const files = new Map();
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute);
      else if (
        entry.isFile() &&
        (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
      ) {
        files.set(
          normalized(path.relative(root, absolute)),
          await readFile(absolute, "utf8"),
        );
      }
    }
  };
  await walk(path.join(root, "src"));
  for (const directory of ["app", "ui"]) await walk(path.join(root, directory));
  return files;
}

export function runSelfTests() {
  const cases = [
    {
      name: "UI-to-simulation",
      files: new Map([
        ["ui/bad.tsx", 'import "../src/simulation/run.js";'],
        ["src/simulation/run.ts", "export {};"],
      ]),
      expected: "UI-to-engine import",
    },
    {
      name: "UI-to-root-facade",
      files: new Map([
        ["ui/bad.tsx", 'import "../src/verticalSlice2.js";'],
        ["src/verticalSlice2.ts", "export {};"],
      ]),
      expected: "UI-to-engine import",
    },
    {
      name: "engine-to-new-UI",
      files: new Map([
        ["src/values/bad.ts", 'import "../../ui/view.js";'],
        ["ui/view.tsx", "export {};"],
      ]),
      expected: "engine-to-UI import",
    },
    {
      name: "engine-to-UI",
      files: new Map([
        ["src/values/bad.ts", 'import "../webApp.js";'],
        ["src/webApp.ts", "export {};"],
      ]),
      expected: "engine-to-UI import",
    },
    {
      name: "engine-to-application",
      files: new Map([
        ["src/simulation/bad.ts", 'import "../application/index.js";'],
        ["src/application/index.ts", "export {};"],
      ]),
      expected: "engine-to-application import",
    },
    {
      name: "lower-to-simulation",
      files: new Map([
        ["src/state/bad.ts", 'import "../simulation/run.js";'],
        ["src/simulation/run.ts", "export {};"],
      ]),
      expected: "lower-module-to-simulation import",
    },
    {
      name: "run-facade-bypass",
      files: new Map([
        ["src/state/bad.ts", 'import { createRunContext } from "../run.js";'],
        ["src/run.ts", 'export * from "./simulation/run.js";'],
        ["src/simulation/run.ts", "export const createRunContext = () => {};"],
      ]),
      expected: "engine implementation imports compatibility facade",
    },
    {
      name: "kernel-facade-bypass",
      files: new Map([
        ["src/rules/bad.ts", 'import { SemanticRunner } from "../kernel.js";'],
        [
          "src/kernel.ts",
          'export { SemanticRunner } from "./simulation/kernel.js";',
        ],
        ["src/simulation/kernel.ts", "export class SemanticRunner {}"],
      ]),
      expected: "engine implementation imports compatibility facade",
    },
    {
      name: "runtime-cycle",
      files: new Map([
        ["src/values/a.ts", 'import "./b.js";'],
        ["src/values/b.ts", 'import "./a.js";'],
      ]),
      expected: "runtime import cycle",
    },
    {
      name: "primitive-to-accounting",
      files: new Map([
        ["src/primitives/bad.ts", 'import "../accounting/index.js";'],
        ["src/accounting/index.ts", "export {};"],
      ]),
      expected: "primitive-authority-boundary import",
    },
    {
      name: "primitive-to-state",
      files: new Map([
        ["src/primitives/bad.ts", 'import "../state/index.js";'],
        ["src/state/index.ts", "export {};"],
      ]),
      expected: "primitive-authority-boundary import",
    },
  ];
  for (const testCase of cases) {
    const errors = validateSources(testCase.files);
    if (!errors.some((error) => error.includes(testCase.expected))) {
      throw new Error(
        `Architecture validator self-test failed: ${testCase.name}`,
      );
    }
  }
  const allowedApplicationImports = validateSources(
    new Map([
      [
        "src/application/allowed.ts",
        'import "../model/index.js"; import "../simulation/run.js";',
      ],
      ["src/model/index.ts", "export {};"],
      ["src/simulation/run.ts", "export {};"],
    ]),
  );
  if (allowedApplicationImports.length > 0) {
    throw new Error(
      `Architecture validator self-test failed: application inward imports: ${allowedApplicationImports.join(", ")}`,
    );
  }
  const forbiddenTranslationImport = validateSources(
    new Map([
      [
        "src/application/personalMvp.ts",
        'import type { VerticalSlice2Input } from "../simulation/verticalSlice2.js";',
      ],
      [
        "src/simulation/verticalSlice2.ts",
        "export interface VerticalSlice2Input {}",
      ],
    ]),
  );
  if (
    !forbiddenTranslationImport.some((error) =>
      error.includes("compiler-owned VS2 translation shape"),
    )
  )
    throw new Error(
      "Architecture validator self-test failed: outside-compiler translation import",
    );
  const allowedCompilerTranslationImport = validateSources(
    new Map([
      [
        "src/application/compiler/cashFlow.ts",
        'import type { VerticalSlice2Input } from "../../simulation/verticalSlice2.js";',
      ],
      [
        "src/simulation/verticalSlice2.ts",
        "export interface VerticalSlice2Input {}",
      ],
    ]),
  );
  if (allowedCompilerTranslationImport.length > 0)
    throw new Error(
      `Architecture validator self-test failed: compiler translation import: ${allowedCompilerTranslationImport.join(", ")}`,
    );
  const forbiddenLiabilityTranslationImport = validateSources(
    new Map([
      [
        "src/application/personalMvp.ts",
        'import type { FixedAmortizingLoan } from "../simulation/verticalSlice4.js";',
      ],
      [
        "src/simulation/verticalSlice4.ts",
        "export interface FixedAmortizingLoan {}",
      ],
    ]),
  );
  if (
    !forbiddenLiabilityTranslationImport.some((error) =>
      error.includes("compiler-owned VS4 translation shape"),
    )
  )
    throw new Error(
      "Architecture validator self-test failed: outside-compiler VS4 translation import",
    );
  const forbiddenTranslationForms = [
    'import type { VerticalSlice2Input as Input } from "../simulation/verticalSlice2.js";',
    'import * as vs2 from "../simulation/verticalSlice2.js";',
    'export { VerticalSlice2Input as Input } from "../simulation/verticalSlice2.js";',
    'export * from "../simulation/verticalSlice2.js";',
  ];
  for (const source of forbiddenTranslationForms) {
    const errors = validateSources(
      new Map([
        ["src/application/bad.ts", source],
        [
          "src/simulation/verticalSlice2.ts",
          "export interface VerticalSlice2Input {}",
        ],
      ]),
    );
    if (
      !errors.some((error) => error.includes("compiler-owned VS2 translation"))
    )
      throw new Error(`Architecture validator self-test failed: ${source}`);
  }
  const facadeBypass = validateSources(
    new Map([
      ["src/application/bad-facade.ts", 'import * as vs2 from "../verticalSlice2.js";'],
      ["src/verticalSlice2.ts", "export interface VerticalSlice2Input {}"],
    ]),
  );
  if (!facadeBypass.some((error) => error.includes("compiler-owned VS2 translation")))
    throw new Error("Architecture validator self-test failed: root VS2 facade bypass");
  const allowedTranslationImports = validateSources(
    new Map([
      [
        "src/application/allowed-vs2.ts",
        'import { runVerticalSlice2 } from "../simulation/verticalSlice2.js";',
      ],
      [
        "src/application/unrelated.ts",
        'import type { VerticalSlice2Input } from "../other/verticalSlice2.js";',
      ],
      [
        "src/simulation/verticalSlice2.ts",
        "export const runVerticalSlice2 = () => {};",
      ],
      [
        "src/other/verticalSlice2.ts",
        "export interface VerticalSlice2Input {}",
      ],
    ]),
  );
  if (allowedTranslationImports.length > 0)
    throw new Error(
      `Architecture validator self-test failed: precise VS2 boundary: ${allowedTranslationImports.join(", ")}`,
    );
  const allowedUiImports = validateSources(
    new Map([
      ["ui/allowed.tsx", 'import "../src/application/index.js";'],
      ["src/application/index.ts", "export {};"],
    ]),
  );
  if (allowedUiImports.length > 0) {
    throw new Error(
      `Architecture validator self-test failed: UI-to-application import: ${allowedUiImports.join(", ")}`,
    );
  }
  const modernTargets = ["ui/view.tsx", "app/page.tsx"];
  for (const target of modernTargets) {
    const module = "../../" + target.replace(/\.tsx$/, ".js");
    for (const source of [
      `import "${module}";`, `import type { View } from "${module}";`,
      `export * from "${module}";`, `void import("${module}");`,
      `require("${module}");`, `module.require("${module}");`,
      `require.resolve("${module}");`, `import view = require("${module}");`,
      `type View = import("${module}").View;`,
      `new URL("../../${target}", import.meta.url);`,
    ]) {
      const errors = validateSources(new Map([
        ["src/application/bad.ts", source], [target, "export interface View {}"],
      ]));
      if (!errors.some((error) => error.includes("application-to-UI import")))
        throw new Error(`Architecture validator self-test failed: modern UI reference ${source}`);
    }
  }
  const additionalCases = [
    ["ui/bad.tsx", 'void import("../src/state/index.js");', "src/state/index.ts", "UI-to-engine"],
    ["src/state/bad.ts", 'require("../simulation/run.js");', "src/simulation/run.ts", "lower-module-to-simulation"],
    ["src/primitives/bad.ts", 'void import("../state/index.js");', "src/state/index.ts", "primitive-authority-boundary"],
    ["src/application/bad.ts", 'type T = import("../simulation/verticalSlice2.js").VerticalSlice2Input;', "src/simulation/verticalSlice2.ts", "compiler-owned VS2 translation"],
    ["src/application/bad.ts", 'void import("../simulation/verticalSlice4.js");', "src/simulation/verticalSlice4.ts", "compiler-owned VS4 translation"],
    ["ui/bad.tsx", 'void import(moduleName);', "src/state/index.ts", "unresolved module reference"],
  ];
  for (const [file, source, target, expected] of additionalCases) {
    const errors = validateSources(new Map([[file, source], [target, "export {};"]]));
    if (!errors.some((error) => error.includes(expected)))
      throw new Error(`Architecture validator self-test failed: ${expected}`);
  }
  const allowed = validateSources(new Map([
    ["ui/allowed.tsx", 'void import("../src/application/allowed.js"); new URL("./worker.ts", import.meta.url);'],
    ["ui/worker.ts", "export {};"],
    ["src/application/allowed.ts", 'import "../model/a.js";'],
    ["src/model/a.ts", 'export const later = () => import("./b.js");'],
    ["src/model/b.ts", 'import "./a.js";'],
    ["src/state/types.ts", 'type Context = import("../simulation/run.js").RunContext;'],
    ["src/simulation/run.ts", 'import type { State } from "../state/types.js";'],
    ["src/application/compiler/allowed.ts", 'type Input = import("../../simulation/verticalSlice2.js").VerticalSlice2Input;'],
    ["src/simulation/verticalSlice2.ts", "export interface VerticalSlice2Input {}"],
  ]));
  if (allowed.length) throw new Error(`Architecture validator self-test failed: valid deferred/type/worker references: ${allowed.join(", ")}`);

}

export async function validateRepository(root = defaultRoot) {
  return [...validateSources(await readTypeScriptFiles(root)), ...await validateNavigationRepository(root)];
}

if (path.resolve(process.argv[1] ?? "") === scriptPath) {
  runSelfTests();
  runNavigationSelfTests();
  const errors = await validateRepository();
  if (errors.length > 0) {
    console.error(
      `Architecture validation failed:\n${errors.map((error) => `- ${error}`).join("\n")}`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      "Architecture validation passed: application boundaries, engine/UI direction, internal facade isolation, lower-layer isolation, primitive accounting/state authority, facade shape, browser isolation, static runtime acyclicity, literal nonstatic layer references, and checked-in guidance budgets/navigation are enforced (type-only/deferred references do not establish synchronous cycles). Self-tests passed; native instruction delivery is not certified.",
    );
  }
}
