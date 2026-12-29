import { isGlobalTestTrigger } from "./changed-files";
import {
  type ImportGraph,
  isTestFile,
  transitiveImporters,
  walkFiles,
} from "./import-graph";

export type TestSuite = {
  name: string;
  dir: string;
  runner: "bun" | "node" | "bash";
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  matches: (rel: string) => boolean;
};

export const TEST_SUITES: readonly TestSuite[] = [
  {
    name: "app",
    dir: "app/tests",
    runner: "bun",
    args: ["--preload", "./app/tests/preload-dom.ts"],
    matches: (rel) =>
      rel.startsWith("app/tests/") &&
      !rel.startsWith("app/tests/e2e/") &&
      /\.test\.tsx?$/.test(rel),
  },
  {
    name: "server",
    dir: "server/tests",
    runner: "bun",
    args: ["--timeout", "60000"],
    matches: (rel) =>
      rel.startsWith("server/tests/") && /\.test\.ts$/.test(rel),
  },
  {
    name: "scripts",
    dir: "scripts",
    runner: "bun",
    args: [],
    matches: (rel) => /^scripts\/[^/]+\.test\.ts$/.test(rel),
  },
  {
    name: "agent-computer",
    dir: "agent-computer/tests",
    runner: "bun",
    args: [],
    matches: (rel) =>
      rel.startsWith("agent-computer/tests/") && /\.test\.tsx?$/.test(rel),
  },
  {
    name: "extension",
    dir: "browser-extension/tests",
    runner: "bun",
    args: ["--preload", "./app/tests/preload-dom.ts"],
    env: { RTL_SKIP_AUTO_CLEANUP: "true" },
    matches: (rel) =>
      rel.startsWith("browser-extension/tests/") && /\.test\.tsx?$/.test(rel),
  },
  {
    name: "pc",
    dir: "pc/test",
    runner: "node",
    args: ["--test"],
    matches: (rel) => rel.startsWith("pc/test/") && /\.test\.js$/.test(rel),
  },
  {
    name: "dsh",
    dir: "runtime/dsh/tests",
    runner: "node",
    args: ["--test"],
    matches: (rel) =>
      rel.startsWith("runtime/dsh/tests/") && /\.test\.mjs$/.test(rel),
  },
  {
    name: "ops",
    dir: "scripts/ops",
    runner: "node",
    args: ["--test"],
    matches: (rel) =>
      rel.startsWith("scripts/ops/") && /\.test\.mjs$/.test(rel),
  },
  {
    name: "updater",
    dir: "deploy/updater/tests",
    runner: "bash",
    args: [],
    matches: (rel) =>
      /^deploy\/updater\/tests\/(?:update-cutover|install-scripts-only|install-updater|verify-release|pg-compat|release-gate|update-hold)\.sh$/.test(
        rel,
      ),
  },
];

const SUITE_TRIGGER_PREFIXES: ReadonlyArray<[string, string]> = [
  ["deploy/updater/", "updater"],
];

export function isFormalTest(rel: string): boolean {
  return /^server\/tests\/formal-.*\.test\.ts$/.test(rel);
}

export function isSupportedTestFile(rel: string): boolean {
  return TEST_SUITES.some((suite) => suite.matches(rel));
}

export function suiteForTest(rel: string): TestSuite | null {
  return TEST_SUITES.find((suite) => suite.matches(rel)) ?? null;
}

export function collectTestFiles(
  root: string,
  options: { includeFormal?: boolean } = {},
): string[] {
  return walkFiles(root).filter(
    (rel) =>
      isSupportedTestFile(rel) && (options.includeFormal || !isFormalTest(rel)),
  );
}

export type TestSelection = {
  full: boolean;
  reason?: string;
  tests: string[];
  uncovered: string[];
};

export function selectAffectedTests(
  graph: ImportGraph,
  changedFiles: readonly string[],
  allTests: readonly string[],
): TestSelection {
  const globalTrigger = changedFiles.find(isGlobalTestTrigger);
  if (globalTrigger) {
    return {
      full: true,
      reason: `global trigger: ${globalTrigger}`,
      tests: [...allTests].sort(),
      uncovered: [],
    };
  }
  const selected = new Set<string>();
  const uncovered: string[] = [];
  for (const file of changedFiles) {
    if (isTestFile(file) && isSupportedTestFile(file)) {
      selected.add(file);
      continue;
    }
    const importers = transitiveImporters(graph, [file]);
    let found = false;
    for (const importer of importers) {
      if (isSupportedTestFile(importer)) {
        selected.add(importer);
        found = true;
      }
    }
    if (found) continue;
    if (file.startsWith("app/tests/e2e/")) {
      uncovered.push(file);
      continue;
    }
    const triggered = SUITE_TRIGGER_PREFIXES.find(([prefix]) =>
      file.startsWith(prefix),
    );
    if (triggered) {
      const suiteTests = allTests.filter(
        (test) => suiteForTest(test)?.name === triggered[1],
      );
      if (suiteTests.length > 0) {
        for (const test of suiteTests) selected.add(test);
        continue;
      }
    }
    const suite = TEST_SUITES.find((candidate) =>
      file.startsWith(`${candidate.dir}/`),
    );
    if (suite) {
      const suiteTests = allTests.filter((test) => suite.matches(test));
      if (suiteTests.length > 0) {
        for (const test of suiteTests) selected.add(test);
        continue;
      }
    }
    if (!isTestFile(file)) uncovered.push(file);
  }
  return {
    full: false,
    tests: [...selected].sort(),
    uncovered: uncovered.sort(),
  };
}

export type SuiteCommand = {
  suite: string;
  cmd: string[];
  files: string[];
  env: Record<string, string>;
};

export function buildSuiteCommands(tests: readonly string[]): SuiteCommand[] {
  const grouped = new Map<string, string[]>();
  for (const test of tests) {
    const suite = suiteForTest(test);
    if (!suite) continue;
    const list = grouped.get(suite.name) ?? [];
    list.push(test);
    grouped.set(suite.name, list);
  }
  const commands: SuiteCommand[] = [];
  for (const suite of TEST_SUITES) {
    const files = grouped.get(suite.name);
    if (!files || files.length === 0) continue;
    const sortedFiles = [...files].sort();
    const cmd =
      suite.runner === "bun"
        ? ["bun", "test", ...suite.args, ...sortedFiles]
        : suite.runner === "node"
          ? ["node", ...suite.args, ...sortedFiles]
          : ["bash", ...sortedFiles];
    commands.push({
      suite: suite.name,
      cmd,
      files: sortedFiles,
      env: { ...(suite.env ?? {}) },
    });
  }
  return commands;
}
