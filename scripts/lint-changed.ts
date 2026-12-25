import path from "node:path";
import {
  getChangedFiles,
  isGlobalLintTrigger,
  normalizeRepoPath,
} from "./lib/changed-files";
import {
  buildImportGraph,
  directImporters,
  type ImportGraph,
  isLintableFile,
} from "./lib/import-graph";

export type LintCliOptions = {
  base?: string;
  related: boolean;
  list: boolean;
  help: boolean;
  files: string[];
};

const USAGE = `用法：bun scripts/lint-changed.ts [选项] [文件...]

只 lint 变更文件及其直接 importer（包含 type-only importer）。
默认比较 origin/main（没有则 main，再没有则 HEAD）与当前工作区，包含未跟踪文件。
biome.json 等全局配置变化时回退到全量 lint（bun run lint）。

选项：
  --base <ref>   指定比较基准（例如 origin/main、HEAD~1）
  --related      把后面的文件当作变更文件
  --list         只列出要 lint 的文件，不运行
  --help         显示帮助`;

export function parseLintArgs(argv: readonly string[]): LintCliOptions {
  const options: LintCliOptions = {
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

export type LintSelection = {
  full: boolean;
  reason?: string;
  files: string[];
};

export function selectLintTargets(
  graph: ImportGraph,
  changedFiles: readonly string[],
): LintSelection {
  const globalTrigger = changedFiles.find(isGlobalLintTrigger);
  if (globalTrigger) {
    return {
      full: true,
      reason: `global trigger: ${globalTrigger}`,
      files: [],
    };
  }
  const targets = new Set<string>();
  for (const file of changedFiles) {
    if (isLintableFile(file) && graph.fileSet.has(file)) targets.add(file);
    for (const importer of directImporters(graph, [file])) {
      if (isLintableFile(importer)) targets.add(importer);
    }
  }
  return { full: false, files: [...targets].sort() };
}

function main(): number {
  const root = path.resolve(import.meta.dir, "..");
  let options: LintCliOptions;
  try {
    options = parseLintArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `[lint:changed] ${error instanceof Error ? error.message : String(error)}`,
    );
    return 64;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  let changed: string[];
  if (options.related) {
    if (options.files.length === 0) {
      console.error("[lint:changed] --related 需要至少一个文件");
      return 64;
    }
    changed = options.files.map((file) => normalizeRepoPath(root, file)).sort();
  } else {
    try {
      changed = getChangedFiles(root, { base: options.base });
    } catch (error) {
      console.error(
        `[lint:changed] ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
  }
  if (changed.length === 0) {
    console.log("[lint:changed] 没有变更文件");
    return 0;
  }
  const graph = buildImportGraph(root);
  const selection = selectLintTargets(graph, changed);
  if (selection.full) {
    console.log(`[lint:changed] 全量 lint：${selection.reason ?? "full"}`);
    if (options.list) {
      console.log("full");
      return 0;
    }
    const proc = Bun.spawnSync(["bun", "run", "lint"], {
      cwd: root,
      stdio: ["inherit", "inherit", "inherit"],
    });
    return proc.exitCode ?? 1;
  }
  console.log(
    `[lint:changed] 变更文件 ${changed.length} 个，选中 ${selection.files.length} 个 lint 目标（变更文件 + 直接 importer）`,
  );
  if (options.list) {
    for (const file of selection.files) console.log(file);
    return 0;
  }
  if (selection.files.length === 0) {
    console.log("[lint:changed] 没有可 lint 的变更文件");
    return 0;
  }
  const proc = Bun.spawnSync(
    [
      "bunx",
      "biome",
      "lint",
      "--error-on-warnings",
      "--files-ignore-unknown=true",
      "--no-errors-on-unmatched",
      ...selection.files,
    ],
    {
      cwd: root,
      stdio: ["inherit", "inherit", "inherit"],
    },
  );
  return proc.exitCode ?? 1;
}

if (import.meta.main) {
  process.exit(main());
}
