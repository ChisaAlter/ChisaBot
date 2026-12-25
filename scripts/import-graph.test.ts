import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildImportGraph,
  directImporters,
  extractImportSpecifiers,
  isLintableFile,
  isTestFile,
  resolveImport,
  transitiveImporters,
} from "./lib/import-graph";
import {
  buildSuiteCommands,
  collectTestFiles,
  selectAffectedTests,
} from "./lib/test-suites";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "chisabot-import-graph-"));
  for (const [name, content] of Object.entries(files)) {
    const absolute = path.join(root, name);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  return root;
}

const GRAPH_FILES: Record<string, string> = {
  "app/src/a.ts": `import { b } from "./b";\nimport type { C } from "./c";\nexport const x: C = b;\n`,
  "app/src/b.ts": `import { c } from "./c.js";\nexport const b = c;\n`,
  "app/src/c.ts": `export const c = 1;\nexport type C = number;\n`,
  "app/src/alias-user.ts": `import { c } from "@/c";\nexport const y = c;\n`,
  "app/src/dynamic.ts": `export async function load() {\n  return import("./c");\n}\n`,
  "app/src/require-user.cjs": `const c = require("./c");\nmodule.exports = c;\n`,
  "app/src/other.ts": `export const other = 1;\n`,
  "app/tests/a.test.ts": `import { x } from "../src/a";\nimport { y } from "../src/alias-user";\nexport const z = [x, y];\n`,
  "app/tests/type.test.ts": `import type { C } from "../src/c";\nexport const value: C = 1;\n`,
  "app/tests/dynamic.test.ts": `import { load } from "../src/dynamic";\nexport const loaded = load;\n`,
  "app/tests/require.test.ts": `import "../src/require-user.cjs";\n`,
  "app/tests/other.test.ts": `import { other } from "../src/other";\nexport const value = other;\n`,
  "app/tests/fixture.json": `{"ok":true}\n`,
  "deploy/updater/update.sh": `#!/bin/sh\n`,
  "deploy/updater/tests/release-gate.sh": `#!/bin/sh\n`,
  "package.json": `{"name":"fixture"}\n`,
  "README.md": `# fixture\n`,
};

describe("import graph", () => {
  test("extracts static, type-only, dynamic and require imports", () => {
    const specifiers = extractImportSpecifiers(
      `import { a } from "./a";\nimport type { B } from "./b";\nexport * from "./c";\nconst d = require("./d");\nconst e = require.resolve("./e");\nconst f = import("./f");\ntype G = import("./g").G;\n`,
      "app/src/sample.ts",
    );
    expect(specifiers).toEqual([
      "./a",
      "./b",
      "./c",
      "./d",
      "./e",
      "./f",
      "./g",
    ]);
  });

  test("resolves relative, extensionless, .js-to-.ts, alias and index imports", () => {
    const fileSet = new Set([
      "app/src/a.ts",
      "app/src/b.tsx",
      "app/src/dir/index.ts",
      "app/src/data.json",
    ]);
    expect(resolveImport("./a", "app/src/x.ts", fileSet)).toBe("app/src/a.ts");
    expect(resolveImport("./b.js", "app/src/x.ts", fileSet)).toBe(
      "app/src/b.tsx",
    );
    expect(resolveImport("./dir", "app/src/x.ts", fileSet)).toBe(
      "app/src/dir/index.ts",
    );
    expect(resolveImport("@/data.json", "app/src/x.ts", fileSet)).toBe(
      "app/src/data.json",
    );
    expect(resolveImport("react", "app/src/x.ts", fileSet)).toBeNull();
    expect(resolveImport("../../outside", "app/src/x.ts", fileSet)).toBeNull();
  });

  test("builds reverse edges including type-only importers", () => {
    const root = fixture(GRAPH_FILES);
    try {
      const graph = buildImportGraph(root);
      expect(graph.imports.get("app/src/a.ts")).toEqual(
        new Set(["app/src/b.ts", "app/src/c.ts"]),
      );
      expect(graph.imports.get("app/src/b.ts")).toEqual(
        new Set(["app/src/c.ts"]),
      );
      expect(graph.imports.get("app/src/alias-user.ts")).toEqual(
        new Set(["app/src/c.ts"]),
      );
      expect(graph.imports.get("app/src/dynamic.ts")).toEqual(
        new Set(["app/src/c.ts"]),
      );
      expect(graph.imports.get("app/src/require-user.cjs")).toEqual(
        new Set(["app/src/c.ts"]),
      );
      const direct = directImporters(graph, ["app/src/c.ts"]);
      expect(direct.has("app/src/a.ts")).toBe(true);
      expect(direct.has("app/src/b.ts")).toBe(true);
      expect(direct.has("app/src/alias-user.ts")).toBe(true);
      expect(direct.has("app/src/dynamic.ts")).toBe(true);
      expect(direct.has("app/src/require-user.cjs")).toBe(true);
      expect(direct.has("app/tests/type.test.ts")).toBe(true);
      expect(direct.has("app/tests/a.test.ts")).toBe(false);
      const transitive = transitiveImporters(graph, ["app/src/c.ts"]);
      expect(transitive.has("app/tests/a.test.ts")).toBe(true);
      expect(transitive.has("app/tests/type.test.ts")).toBe(true);
      expect(transitive.has("app/tests/dynamic.test.ts")).toBe(true);
      expect(transitive.has("app/tests/require.test.ts")).toBe(true);
      expect(transitive.has("app/tests/other.test.ts")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("selects affected tests transitively and falls back to the suite for test fixtures", () => {
    const root = fixture(GRAPH_FILES);
    try {
      const graph = buildImportGraph(root);
      const allTests = collectTestFiles(root);
      expect(allTests).toEqual([
        "app/tests/a.test.ts",
        "app/tests/dynamic.test.ts",
        "app/tests/other.test.ts",
        "app/tests/require.test.ts",
        "app/tests/type.test.ts",
        "deploy/updater/tests/release-gate.sh",
      ]);
      const fromSource = selectAffectedTests(graph, ["app/src/c.ts"], allTests);
      expect(fromSource.full).toBe(false);
      expect(fromSource.tests).toEqual([
        "app/tests/a.test.ts",
        "app/tests/dynamic.test.ts",
        "app/tests/require.test.ts",
        "app/tests/type.test.ts",
      ]);
      const fromTest = selectAffectedTests(
        graph,
        ["app/tests/other.test.ts"],
        allTests,
      );
      expect(fromTest.tests).toEqual(["app/tests/other.test.ts"]);
      const fromFixture = selectAffectedTests(
        graph,
        ["app/tests/fixture.json"],
        allTests,
      );
      expect(fromFixture.tests).toEqual(
        allTests.filter((test) => test.startsWith("app/tests/")),
      );
      const fromUpdater = selectAffectedTests(
        graph,
        ["deploy/updater/update.sh"],
        allTests,
      );
      expect(fromUpdater.tests).toEqual([
        "deploy/updater/tests/release-gate.sh",
      ]);
      const global = selectAffectedTests(graph, ["package.json"], allTests);
      expect(global.full).toBe(true);
      expect(global.tests).toEqual(allTests);
      const docs = selectAffectedTests(graph, ["README.md"], allTests);
      expect(docs.tests).toEqual([]);
      expect(docs.uncovered).toEqual(["README.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("groups selected tests into suite commands with the right runner and env", () => {
    const commands = buildSuiteCommands([
      "scripts/foo.test.ts",
      "app/tests/a.test.ts",
      "server/tests/x.test.ts",
      "browser-extension/tests/e.test.tsx",
      "pc/test/p.test.js",
      "runtime/dsh/tests/d.test.mjs",
      "scripts/ops/o.test.mjs",
      "deploy/updater/tests/release-gate.sh",
    ]);
    expect(commands.map((command) => command.suite)).toEqual([
      "app",
      "server",
      "scripts",
      "extension",
      "pc",
      "dsh",
      "ops",
      "updater",
    ]);
    expect(commands[0]?.cmd).toEqual([
      "bun",
      "test",
      "--preload",
      "./app/tests/preload-dom.ts",
      "app/tests/a.test.ts",
    ]);
    expect(commands[1]?.cmd).toEqual([
      "bun",
      "test",
      "--timeout",
      "60000",
      "server/tests/x.test.ts",
    ]);
    expect(commands[2]?.cmd).toEqual(["bun", "test", "scripts/foo.test.ts"]);
    expect(commands[3]?.cmd).toEqual([
      "bun",
      "test",
      "--preload",
      "./app/tests/preload-dom.ts",
      "browser-extension/tests/e.test.tsx",
    ]);
    expect(commands[3]?.env).toEqual({ RTL_SKIP_AUTO_CLEANUP: "true" });
    expect(commands[4]?.cmd).toEqual(["node", "--test", "pc/test/p.test.js"]);
    expect(commands[5]?.cmd).toEqual([
      "node",
      "--test",
      "runtime/dsh/tests/d.test.mjs",
    ]);
    expect(commands[6]?.cmd).toEqual([
      "node",
      "--test",
      "scripts/ops/o.test.mjs",
    ]);
    expect(commands[7]?.cmd).toEqual([
      "bash",
      "deploy/updater/tests/release-gate.sh",
    ]);
    expect(commands[0]?.files).toEqual(["app/tests/a.test.ts"]);
  });

  test("recognizes test and lintable file extensions", () => {
    expect(isTestFile("app/tests/a.test.tsx")).toBe(true);
    expect(isTestFile("scripts/ops/a.test.mjs")).toBe(true);
    expect(isTestFile("app/tests/e2e/chat-core.e2e.ts")).toBe(false);
    expect(isLintableFile("app/src/a.tsx")).toBe(true);
    expect(isLintableFile("app/src/styles.css")).toBe(true);
    expect(isLintableFile("deploy/updater/health.sh")).toBe(false);
  });
});
