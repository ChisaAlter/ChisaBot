import path from "node:path";
import { getChangedFiles, normalizeRepoPath } from "./lib/changed-files";
import { buildImportGraph } from "./lib/import-graph";
import {
  buildSuiteCommands,
  collectTestFiles,
  type SuiteCommand,
  selectAffectedTests,
} from "./lib/test-suites";

export type CliOptions = {
  base?: string;
  all: boolean;
  related: boolean;
  list: boolean;
  help: boolean;
  files: string[];
};

const USAGE = `用法：bun scripts/run-changed-tests.ts [选项] [文件...]

按 git diff 的 import graph 选出受影响的测试文件并运行。
默认比较 origin/main（没有则 main，再没有则 HEAD）与当前工作区，包含未跟踪文件。

选项：
  --base <ref>   指定比较基准（例如 origin/main、HEAD~1）
  --all          运行全部支持的测试文件
  --related      把后面的文件当作变更文件（bun run test:related -- <文件...>）
  --list         只列出选中的测试文件，不运行
  --help         显示帮助`;

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    all: false,
    related: false,
    list: false,
    help: false,
    files: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--base") {
      const value = argv[index + 1];
      if (!value) throw new Error("--base 需要一个 git ref");
      options.base = value;
      index += 1;
    } else if (arg === "--all") {
      options.all = true;
    } else if (arg === "--related") {
      options.related = true;
    } else if (arg === "--list") {
      options.list = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--") {
    } else if (arg.startsWith("-")) {
      throw new Error(`未知选项：${arg}`);
    } else {
      options.files.push(arg);
      options.related = true;
    }
  }
  return options;
}

export type SuiteRunResult = {
  suite: string;
  ok: boolean;
  exitCode: number;
};

export function runSuiteCommands(
  commands: readonly SuiteCommand[],
  root: string,
): SuiteRunResult[] {
  const results: SuiteRunResult[] = [];
  for (const command of commands) {
    console.log(
      `[test:changed] suite ${command.suite}: ${command.files.length} file(s)`,
    );
    const proc = Bun.spawnSync(command.cmd, {
      cwd: root,
      env: { ...process.env, ...command.env },
      stdio: ["inherit", "inherit", "inherit"],
    });
    const exitCode = proc.exitCode ?? 1;
    results.push({ suite: command.suite, ok: exitCode === 0, exitCode });
  }
  return results;
}

function main(): number {
  const root = path.resolve(import.meta.dir, "..");
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `[test:changed] ${error instanceof Error ? error.message : String(error)}`,
    );
    return 64;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const label = options.related ? "test:related" : "test:changed";
  let changed: string[];
  if (options.all) {
    changed = [];
  } else if (options.related) {
    if (options.files.length === 0) {
      console.error(`[${label}] --related 需要至少一个文件`);
      return 64;
    }
    changed = options.files.map((file) => normalizeRepoPath(root, file)).sort();
  } else {
    try {
      changed = getChangedFiles(root, { base: options.base });
    } catch (error) {
      console.error(
        `[${label}] ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
  }
  if (!options.all && changed.length === 0) {
    console.log(`[${label}] 没有变更文件`);
    return 0;
  }
  const graph = buildImportGraph(root);
  const allTests = collectTestFiles(root);
  const selection = options.all
    ? {
        full: true,
        reason: "--all",
        tests: collectTestFiles(root, { includeFormal: true }),
        uncovered: [],
      }
    : selectAffectedTests(graph, changed, allTests);
  if (!options.all) {
    console.log(
      `[${label}] 变更文件 ${changed.length} 个：${changed.slice(0, 12).join(", ")}${changed.length > 12 ? " …" : ""}`,
    );
  }
  if (selection.full) {
    console.log(`[${label}] 全量测试：${selection.reason ?? "full"}`);
  } else {
    console.log(
      `[${label}] 选中 ${selection.tests.length} 个测试文件（共 ${allTests.length} 个非 formal 测试）`,
    );
  }
  if (selection.uncovered.length > 0) {
    console.log(
      `[${label}] 未匹配到测试的变更文件 ${selection.uncovered.length} 个：${selection.uncovered.slice(0, 12).join(", ")}${selection.uncovered.length > 12 ? " …" : ""}`,
    );
  }
  if (options.list) {
    for (const test of selection.tests) console.log(test);
    return 0;
  }
  if (selection.tests.length === 0) {
    console.log(`[${label}] 没有受影响的测试文件`);
    return 0;
  }
  const commands = buildSuiteCommands(selection.tests);
  const results = runSuiteCommands(commands, root);
  const failed = results.filter((result) => !result.ok);
  if (failed.length > 0) {
    console.error(
      `[${label}] 失败：${failed.map((result) => `${result.suite}(exit ${result.exitCode})`).join(", ")}`,
    );
    return 1;
  }
  console.log(
    `[${label}] 全部通过：${selection.tests.length} 个测试文件，${results.length} 个套件`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
