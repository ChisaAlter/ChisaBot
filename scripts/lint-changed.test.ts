import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildImportGraph } from "./lib/import-graph";
import { parseLintArgs, selectLintTargets } from "./lint-changed";

const ROOT = path.resolve(import.meta.dir, "..");

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "chisabot-lint-changed-"));
  for (const [name, content] of Object.entries(files)) {
    const absolute = path.join(root, name);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  return root;
}

describe("lint changed selection", () => {
  test("includes changed files and direct importers, including type-only importers", () => {
    const root = fixture({
      "app/src/a.ts": "export const a = 1;\n",
      "app/src/b.ts": `import { a } from "./a";\nexport const b = a;\n`,
      "app/src/c.ts": `import { b } from "./b";\nexport const c = b;\n`,
      "app/src/type.ts": `import type { a } from "./a";\nexport type A = typeof a;\n`,
      "app/src/styles.css": ".a { color: red; }\n",
      "app/tests/a.test.ts": `import { a } from "../src/a";\nexport const value = a;\n`,
      "deploy/updater/health.sh": "#!/bin/sh\n",
      "biome.json": "{}\n",
    });
    try {
      const graph = buildImportGraph(root);
      const selection = selectLintTargets(graph, ["app/src/a.ts"]);
      expect(selection.full).toBe(false);
      expect(selection.files).toEqual([
        "app/src/a.ts",
        "app/src/b.ts",
        "app/src/type.ts",
        "app/tests/a.test.ts",
      ]);
      expect(selection.files).not.toContain("app/src/c.ts");
      expect(selectLintTargets(graph, ["app/src/styles.css"]).files).toEqual([
        "app/src/styles.css",
      ]);
      expect(
        selectLintTargets(graph, ["deploy/updater/health.sh"]).files,
      ).toEqual([]);
      const full = selectLintTargets(graph, ["biome.json"]);
      expect(full.full).toBe(true);
      expect(full.reason).toContain("biome.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parses base, list and related files", () => {
    expect(parseLintArgs(["--base", "origin/main", "--list"])).toEqual({
      base: "origin/main",
      related: false,
      list: true,
      help: false,
      files: [],
    });
    expect(parseLintArgs(["app/src/a.ts"])).toMatchObject({
      related: true,
      files: ["app/src/a.ts"],
    });
    expect(() => parseLintArgs(["--base"])).toThrow("--base");
    expect(() => parseLintArgs(["--unknown"])).toThrow("未知选项");
  });

  test("lists changed files and direct importers in this repository", () => {
    const proc = Bun.spawnSync(
      [
        "bun",
        "scripts/lint-changed.ts",
        "--related",
        "scripts/lib/import-graph.ts",
        "--list",
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const output = proc.stdout.toString();
    expect(output).toContain("scripts/lib/import-graph.ts");
    expect(output).toContain("scripts/run-changed-tests.ts");
    expect(output).toContain("scripts/lint-changed.ts");
  });
});
